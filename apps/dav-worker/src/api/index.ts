import {
	isRecord,
	isUuid,
	mapConcurrent,
	normalizeBookmarkHub,
	readJsonBody,
	type BookmarkHub,
	type CalendarEvent,
	type CalendarSummary,
	type FileEntry,
} from '@r2-webdav/shared-types';
import { Lunar } from 'lunar-typescript';
import type { Env } from '../env';
import {
	createSession,
	clearLoginFailures,
	loginRetryAfter,
	listSessions,
	revokeRequestSession,
	revokeSession,
	recordLoginFailure,
	sessionCookie,
	type SessionContext,
	verifyCredentials,
} from '../auth';
import { DatabaseSetupError } from '../shared/database';
import { handleWebDav } from '../webdav';
import {
	calendarEventMetadata,
	calendarEventMetadataOverlaps,
	createIcs,
	hasValidCalendarDate,
	isComplexCalendarEvent,
	parseIcs,
} from '../shared/ical';
import { withMutationLease } from '../shared/lease';
import {
	cancelBody,
	errorFromStatus,
	failedReadIsNotModified,
	jsonData,
	jsonError,
	methodNotAllowed,
	objectContentRange,
} from '../shared/http';
import {
	bumpCalendarCtag,
	calendarKey,
	fileKey,
	listAll,
	normalizePath,
	R2_READ_CONCURRENCY,
	readCalendarMeta,
} from '../shared/storage';

const MAX_JSON_BYTES = 64 * 1024;
const MAX_CALENDAR_RANGE_MS = 5 * 366 * 24 * 60 * 60_000;
const MAX_FILE_LIST_ENTRIES = 5_000;
const MAX_CALENDAR_OBJECTS = 10_000;
const MAX_CALENDAR_LIST_OBJECTS = 400;
const MAX_ICS_BYTES = 1024 * 1024;
const MAX_CALENDAR_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_CALENDAR_JSON_BYTES = 8 * 1024 * 1024;
const MAX_CALENDAR_READ_OBJECTS = 400;
const encoder = new TextEncoder();
const SAFE_EVENT_RESOURCE_NAME = /^[A-Za-z0-9._@-]{1,204}\.ics$/;
const SAFE_EVENT_UID_FILENAME = /^[A-Za-z0-9._@-]{1,200}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

function validEventUid(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 200 && !CONTROL_CHARACTERS.test(value);
}

function validEventResourceName(value: unknown): value is string {
	return typeof value === 'string' && SAFE_EVENT_RESOURCE_NAME.test(value);
}

async function readObjectBody(
	request: Request,
	maxBytes = MAX_JSON_BYTES,
): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
		await cancelBody(request.body);
		return jsonError('BAD_REQUEST', 'Content-Type must be application/json', 415);
	}
	const result = await readJsonBody(request, maxBytes);
	if (!result.ok) {
		return result.tooLarge
			? jsonError('PAYLOAD_TOO_LARGE', 'Request body is too large', 413)
			: jsonError('BAD_REQUEST', 'Request body must be valid JSON', 400);
	}
	return isRecord(result.value) ? result.value : jsonError('BAD_REQUEST', 'Request body must be a JSON object', 400);
}

function pathUrl(path: string): string {
	return `https://dav.internal/${path.split('/').map(encodeURIComponent).join('/')}`;
}

async function davMutation(
	request: Request,
	env: Env,
	method: string,
	path: string,
	headers?: HeadersInit,
): Promise<Response> {
	const davHeaders = new Headers(headers);
	for (const name of [
		'If-Match',
		'If-None-Match',
		'If-Unmodified-Since',
		'If',
		'Lock-Token',
		'Content-Type',
		'Content-Length',
	]) {
		if (name === 'Content-Length' && method !== 'PUT') continue;
		const value = request.headers.get(name);
		if (value !== null && !davHeaders.has(name)) davHeaders.set(name, value);
	}
	const response = await handleWebDav(
		new Request(pathUrl(path), {
			method,
			headers: davHeaders,
			body: method === 'PUT' ? request.body : undefined,
		}),
		env.bucket,
		env.NOTES_DB,
	);
	if (!response.ok) return errorFromStatus(response.status, (await response.text()) || 'File operation failed');
	return jsonData(
		{ status: response.status, etag: response.headers.get('ETag') ?? undefined },
		{ status: response.status === 204 ? 200 : response.status },
	);
}

async function listFiles(url: URL, env: Env): Promise<Response> {
	const path = normalizePath(url.searchParams.get('path') ?? '');
	if (path === null) return jsonError('BAD_REQUEST', 'Invalid path');
	const key = fileKey(path);
	if (path !== '') {
		const directory = await env.bucket.head(key);
		if (directory === null || directory.customMetadata?.resourcetype !== '<collection />') {
			return jsonError('NOT_FOUND', 'Directory not found', 404);
		}
	}
	const prefix = `${key}/`;
	let cursor: string | undefined;
	const entries: FileEntry[] = [];
	do {
		const page = await env.bucket.list({
			prefix,
			delimiter: '/',
			cursor,
			include: ['httpMetadata', 'customMetadata'],
		});
		for (const object of page.objects) {
			if (object.key === key || object.key.endsWith('/.meta.json')) continue;
			const relative = object.key.slice(prefix.length);
			if (relative === '' || relative.includes('/')) continue;
			entries.push({
				name: relative,
				path: path ? `${path}/${relative}` : relative,
				type: object.customMetadata?.resourcetype === '<collection />' ? 'directory' : 'file',
				size: object.size,
				contentType: object.httpMetadata?.contentType,
				modifiedAt: object.uploaded.toISOString(),
				etag: object.httpEtag,
			});
			if (entries.length > MAX_FILE_LIST_ENTRIES) {
				return jsonError('PAYLOAD_TOO_LARGE', 'Directory contains too many entries', 413);
			}
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
	return jsonData({ path, entries });
}

async function getContent(request: Request, url: URL, env: Env): Promise<Response> {
	const path = normalizePath(url.searchParams.get('path'));
	if (!path) return jsonError('BAD_REQUEST', 'A file path is required');
	const object = await env.bucket.get(fileKey(path), { range: request.headers, onlyIf: request.headers });
	if (object === null) return jsonError('NOT_FOUND', 'File not found', 404);
	if (!('body' in object)) {
		if (failedReadIsNotModified(request)) {
			return new Response(null, {
				status: 304,
				headers: {
					ETag: object.httpEtag,
					'Last-Modified': object.uploaded.toUTCString(),
					'Cache-Control': 'private, no-store',
				},
			});
		}
		return jsonError('PRECONDITION_FAILED', 'File precondition failed', 412);
	}
	if (object.customMetadata?.resourcetype === '<collection />') {
		await cancelBody(object.body);
		return jsonError('BAD_REQUEST', 'Path is a directory');
	}
	if (url.searchParams.get('download') === '1') {
		const { rangeOffset, rangeEnd, contentLength } = objectContentRange(object);
		const fileName = path.split('/').at(-1)!;
		return new Response(object.body, {
			status: request.headers.has('Range') && object.range ? 206 : 200,
			headers: {
				'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
				'Content-Length': String(contentLength),
				ETag: object.httpEtag,
				'Last-Modified': object.uploaded.toUTCString(),
				'Accept-Ranges': 'bytes',
				...(object.range ? { 'Content-Range': `bytes ${rangeOffset}-${rangeEnd}/${object.size}` } : {}),
				'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
				'Content-Security-Policy': "sandbox; default-src 'none'",
				'Cache-Control': 'private, no-store',
			},
		});
	}
	await cancelBody(object.body);
	return jsonData({
		path,
		name: path.split('/').at(-1),
		size: object.size,
		contentType: object.httpMetadata?.contentType ?? 'application/octet-stream',
		modifiedAt: object.uploaded.toISOString(),
		etag: object.httpEtag,
		downloadUrl: `/api/v1/fs/content?path=${encodeURIComponent(path)}&download=1`,
	});
}

async function getBookmarks(env: Env): Promise<Response> {
	const object = await env.bucket.get(fileKey('bookmarkhub.json'));
	if (object === null) return jsonError('NOT_FOUND', 'Bookmark backup not found', 404);
	if (object.size > 5 * 1024 * 1024) {
		await cancelBody(object.body);
		return jsonError('PAYLOAD_TOO_LARGE', 'Bookmark backup is too large', 413);
	}
	try {
		const value = JSON.parse(await object.text()) as unknown;
		const bookmarkHub: BookmarkHub | null = normalizeBookmarkHub(value);
		if (!bookmarkHub) return jsonError('BAD_REQUEST', 'Invalid bookmark backup format', 400);
		return jsonData(bookmarkHub);
	} catch {
		return jsonError('BAD_REQUEST', 'Bookmark backup is not valid JSON', 400);
	}
}

async function listCalendars(env: Env): Promise<Response> {
	const root = 'caldav/default/calendars/';
	const calendars: CalendarSummary[] = [];
	let cursor: string | undefined;
	do {
		const page = await env.bucket.list({
			prefix: root,
			delimiter: '/',
			cursor,
			include: ['customMetadata'],
		});
		const candidates = page.objects.filter(
			(object) => object.key.split('/').length === 4 && object.customMetadata?.resourcetype?.includes('calendar'),
		);
		if (calendars.length + candidates.length > MAX_CALENDAR_LIST_OBJECTS)
			return jsonError('PAYLOAD_TOO_LARGE', 'Too many calendars to list', 413);
		calendars.push(
			...(await mapConcurrent(candidates, R2_READ_CONCURRENCY, async (object) => {
				const id = object.key.split('/').at(-1)!;
				const meta = await readCalendarMeta(env.bucket, id);
				return {
					id,
					displayName: meta?.displayName ?? id,
					color: meta?.color ?? '#10a37f',
					ctag: object.customMetadata?.ctag ?? '1',
				} satisfies CalendarSummary;
			})),
		);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return jsonData(calendars);
}

async function listEvents(url: URL, env: Env, calendarId: string): Promise<Response> {
	if ((await env.bucket.head(calendarKey(calendarId))) === null)
		return jsonError('NOT_FOUND', 'Calendar not found', 404);
	const from = url.searchParams.get('from');
	const to = url.searchParams.get('to');
	if ((from === null) !== (to === null)) return jsonError('BAD_REQUEST', 'Both from and to dates are required');
	const events: CalendarEvent[] = [];
	const fromTime = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
	const toTime = to ? Date.parse(to) : Number.POSITIVE_INFINITY;
	if (
		from !== null &&
		(!Number.isFinite(fromTime) ||
			!Number.isFinite(toTime) ||
			!hasValidCalendarDate(from) ||
			!hasValidCalendarDate(to!) ||
			fromTime >= toTime ||
			toTime - fromTime > MAX_CALENDAR_RANGE_MS)
	) {
		return jsonError('BAD_REQUEST', 'Calendar range must be valid and no longer than five years');
	}
	const overlaps = (event: CalendarEvent) => {
		const start = Date.parse(event.start);
		const end = Date.parse(event.end);
		return (end === start ? start >= fromTime : end > fromTime) && start < toTime;
	};
	const lunarSolarDate = (year: number, event: CalendarEvent): Date | null => {
		if (!event.lunarDate) return null;
		const months = event.lunarDate.leap ? [-event.lunarDate.month, event.lunarDate.month] : [event.lunarDate.month];
		for (const month of months) {
			for (let day = event.lunarDate.day; day >= Math.max(1, event.lunarDate.day - 1); day -= 1) {
				try {
					const solar = Lunar.fromYmd(year, month, day).getSolar();
					return new Date(Date.UTC(solar.getYear(), solar.getMonth() - 1, solar.getDay()));
				} catch {
					// A lunar month can have 29 days, and a selected leap month is absent in most years.
				}
			}
		}
		return null;
	};
	const recurringInstances = (event: CalendarEvent): CalendarEvent[] => {
		if (event.recurrence !== 'yearly' || !Number.isFinite(fromTime) || !Number.isFinite(toTime)) return [event];
		const originalStart = new Date(event.start);
		const duration = Math.max(1, Date.parse(event.end) - originalStart.getTime());
		const startYear = new Date(fromTime).getUTCFullYear() - 1;
		const endYear = new Date(toTime).getUTCFullYear() + 1;
		const instances: CalendarEvent[] = [];
		for (let year = Math.max(startYear, originalStart.getUTCFullYear()); year <= endYear; year += 1) {
			let occurrenceStart: Date;
			if (event.calendarSystem === 'lunar' && event.lunarDate) {
				const converted = lunarSolarDate(year, event);
				if (!converted) continue;
				occurrenceStart = new Date(
					Date.UTC(
						converted.getUTCFullYear(),
						converted.getUTCMonth(),
						converted.getUTCDate(),
						originalStart.getUTCHours(),
						originalStart.getUTCMinutes(),
						originalStart.getUTCSeconds(),
					),
				);
			} else {
				occurrenceStart = new Date(originalStart);
				occurrenceStart.setUTCFullYear(year);
				// RRULE skips invalid dates, including February 29 in non-leap years.
				if (occurrenceStart.getUTCMonth() !== originalStart.getUTCMonth()) continue;
			}
			const instance = {
				...event,
				start: occurrenceStart.toISOString(),
				end: new Date(occurrenceStart.getTime() + duration).toISOString(),
				seriesStart: event.start,
			};
			if (overlaps(instance)) instances.push(instance);
		}
		return instances;
	};
	const objects = await listAll(env.bucket, `${calendarKey(calendarId)}/`, MAX_CALENDAR_OBJECTS + 1);
	if (objects.length > MAX_CALENDAR_OBJECTS) {
		return jsonError('PAYLOAD_TOO_LARGE', 'Calendar contains too many events', 413);
	}
	const eventPrefix = `${calendarKey(calendarId)}/`;
	const eventObjects = objects.filter((object) => {
		const resourceName = object.key.slice(eventPrefix.length);
		return (
			validEventResourceName(resourceName) &&
			object.size <= MAX_ICS_BYTES &&
			calendarEventMetadataOverlaps(object.customMetadata, fromTime, toTime) !== false
		);
	});
	if (eventObjects.length > MAX_CALENDAR_READ_OBJECTS) {
		return jsonError('PAYLOAD_TOO_LARGE', 'Calendar contains too many matching events', 413);
	}
	if (eventObjects.reduce((total, object) => total + object.size, 0) > MAX_CALENDAR_INPUT_BYTES) {
		return jsonError('PAYLOAD_TOO_LARGE', 'Calendar event data is too large to list', 413);
	}
	let responseBytes = 2;
	let actualInputBytes = 0;
	for (let offset = 0; offset < eventObjects.length; offset += R2_READ_CONCURRENCY) {
		const fetched = await mapConcurrent(
			eventObjects.slice(offset, offset + R2_READ_CONCURRENCY),
			R2_READ_CONCURRENCY,
			async (object) => {
				try {
					return { body: await env.bucket.get(object.key), failed: false };
				} catch {
					return { body: null, failed: true };
				}
			},
		);
		const currentBodies = fetched.flatMap(({ body }) => (body === null ? [] : [body]));
		if (fetched.some(({ failed }) => failed)) {
			await Promise.all(currentBodies.map((body) => cancelBody(body.body)));
			return jsonError('INTERNAL_ERROR', 'Calendar storage is unavailable', 503);
		}
		const currentBytes = currentBodies.reduce((total, body) => total + body.size, 0);
		if (
			currentBodies.some((body) => body.size > MAX_ICS_BYTES) ||
			actualInputBytes + currentBytes > MAX_CALENDAR_INPUT_BYTES
		) {
			await Promise.all(currentBodies.map((body) => cancelBody(body.body)));
			return jsonError('PAYLOAD_TOO_LARGE', 'Calendar event data is too large to list', 413);
		}
		actualInputBytes += currentBytes;
		for (let index = 0; index < fetched.length; index += 1) {
			const body = fetched[index].body;
			if (body === null) continue;
			let source: string;
			try {
				source = await body.text();
			} catch {
				await cancelBody(body.body);
				await Promise.all(
					fetched
						.slice(index + 1)
						.flatMap(({ body: remaining }) => (remaining === null ? [] : [cancelBody(remaining.body)])),
				);
				return jsonError('INTERNAL_ERROR', 'Calendar storage is unavailable', 503);
			}
			let parsed: CalendarEvent[];
			try {
				const event = parseIcs(source, calendarId);
				if (isComplexCalendarEvent(event)) {
					parsed = [];
					continue;
				}
				event.etag = body.httpEtag;
				event.resourceName = eventObjects[offset + index].key.slice(eventPrefix.length);
				parsed = event.recurrence === 'yearly' ? recurringInstances(event) : overlaps(event) ? [event] : [];
			} catch {
				// Malformed third-party resources remain accessible through CalDAV but are omitted from JSON views.
				parsed = [];
			}
			for (const event of parsed) {
				responseBytes += encoder.encode(JSON.stringify(event)).byteLength + (events.length ? 1 : 0);
				if (responseBytes > MAX_CALENDAR_JSON_BYTES) {
					await Promise.all(
						fetched
							.slice(index + 1)
							.flatMap(({ body: remaining }) => (remaining === null ? [] : [cancelBody(remaining.body)])),
					);
					return jsonError('PAYLOAD_TOO_LARGE', 'Calendar response is too large', 413);
				}
				events.push(event);
			}
		}
	}
	events.sort((a, b) => a.start.localeCompare(b.start));
	return jsonData(events);
}

async function putEvent(request: Request, env: Env, calendarId: string): Promise<Response> {
	if ((await env.bucket.head(calendarKey(calendarId))) === null)
		return jsonError('NOT_FOUND', 'Calendar not found', 404);
	const input = await readObjectBody(request);
	if (input instanceof Response) return input;
	if (typeof input.title !== 'string' || typeof input.start !== 'string' || typeof input.end !== 'string') {
		return jsonError('BAD_REQUEST', 'title, start and end are required');
	}
	const title = input.title.trim();
	if (!title || title.length > 200) return jsonError('BAD_REQUEST', 'Event title must be between 1 and 200 characters');
	if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > 20_000))
		return jsonError('BAD_REQUEST', 'Event description is too long');
	if (input.location !== undefined && (typeof input.location !== 'string' || input.location.length > 500))
		return jsonError('BAD_REQUEST', 'Event location is too long');
	if (input.allDay !== undefined && typeof input.allDay !== 'boolean')
		return jsonError('BAD_REQUEST', 'Invalid all-day value');
	if (input.kind !== undefined && input.kind !== 'event' && input.kind !== 'birthday')
		return jsonError('BAD_REQUEST', 'Invalid event kind');
	if (input.calendarSystem !== undefined && input.calendarSystem !== 'solar' && input.calendarSystem !== 'lunar')
		return jsonError('BAD_REQUEST', 'Invalid calendar system');
	if (input.recurrence !== undefined && input.recurrence !== 'yearly')
		return jsonError('BAD_REQUEST', 'Invalid recurrence');
	if (input.lunarDate !== undefined && !isRecord(input.lunarDate))
		return jsonError('BAD_REQUEST', 'Invalid lunar date');
	if (
		!hasValidCalendarDate(input.start) ||
		!hasValidCalendarDate(input.end) ||
		!Number.isFinite(Date.parse(input.start)) ||
		!Number.isFinite(Date.parse(input.end)) ||
		Date.parse(input.end) <= Date.parse(input.start)
	) {
		return jsonError('BAD_REQUEST', 'Event dates are invalid');
	}
	if (input.uid !== undefined && !validEventUid(input.uid)) return jsonError('BAD_REQUEST', 'Invalid event UID');
	if (input.resourceName !== undefined && !validEventResourceName(input.resourceName)) {
		return jsonError('BAD_REQUEST', 'Invalid event resource name');
	}
	if (
		input.etag !== undefined &&
		(typeof input.etag !== 'string' || input.etag.length > 200 || CONTROL_CHARACTERS.test(input.etag))
	)
		return jsonError('BAD_REQUEST', 'Invalid event ETag');
	const headerEtag = request.headers.get('If-Match');
	const inputEtag = typeof input.etag === 'string' ? input.etag : null;
	if (headerEtag !== null && inputEtag !== null && headerEtag !== inputEtag) {
		return jsonError('BAD_REQUEST', 'Conflicting event ETags');
	}
	const expectedEtag = headerEtag ?? inputEtag;
	const uid = typeof input.uid === 'string' ? input.uid : crypto.randomUUID();
	const resourceName =
		typeof input.resourceName === 'string'
			? input.resourceName
			: SAFE_EVENT_UID_FILENAME.test(uid)
				? `${uid}.ics`
				: `${crypto.randomUUID()}.ics`;
	const lunarDate = isRecord(input.lunarDate) ? input.lunarDate : null;
	const validLunarDate =
		input.calendarSystem === 'lunar' &&
		lunarDate !== null &&
		typeof lunarDate.year === 'number' &&
		typeof lunarDate.month === 'number' &&
		typeof lunarDate.day === 'number' &&
		Number.isInteger(lunarDate.year) &&
		Number.isInteger(lunarDate.month) &&
		Number.isInteger(lunarDate.day) &&
		(lunarDate.leap === undefined || typeof lunarDate.leap === 'boolean') &&
		lunarDate.month >= 1 &&
		lunarDate.month <= 12 &&
		lunarDate.day >= 1 &&
		lunarDate.day <= 30;
	const event: CalendarEvent = {
		uid,
		resourceName,
		title,
		start: new Date(input.start).toISOString(),
		end: new Date(input.end).toISOString(),
		allDay: input.kind === 'birthday' ? true : Boolean(input.allDay),
		description: typeof input.description === 'string' ? input.description.trim() || undefined : undefined,
		location: typeof input.location === 'string' ? input.location.trim() || undefined : undefined,
		calendarId,
		kind: input.kind === 'birthday' ? 'birthday' : 'event',
		calendarSystem: input.calendarSystem === 'lunar' ? 'lunar' : 'solar',
		recurrence: input.kind === 'birthday' || input.recurrence === 'yearly' ? 'yearly' : undefined,
		lunarDate: validLunarDate
			? {
					year: lunarDate.year as number,
					month: lunarDate.month as number,
					day: lunarDate.day as number,
					leap: lunarDate.leap === true,
				}
			: undefined,
	};
	if (event.calendarSystem === 'lunar' && !event.lunarDate) {
		return jsonError('BAD_REQUEST', 'A valid lunar date is required');
	}
	if (event.lunarDate) {
		try {
			Lunar.fromYmd(
				event.lunarDate.year,
				event.lunarDate.leap ? -event.lunarDate.month : event.lunarDate.month,
				event.lunarDate.day,
			);
		} catch {
			return jsonError('BAD_REQUEST', 'The selected lunar date does not exist');
		}
	}
	if (event.allDay) {
		// DATE resources have no time component. Persist exactly the dates returned
		// by the API so range metadata cannot disagree with the generated ICS.
		event.start = `${event.start.slice(0, 10)}T00:00:00.000Z`;
		event.end = `${event.end.slice(0, 10)}T00:00:00.000Z`;
		if (event.kind !== 'birthday' && Date.parse(event.end) <= Date.parse(event.start)) {
			return jsonError('BAD_REQUEST', 'All-day events must end on a later date');
		}
	}
	if (event.kind === 'birthday') event.end = new Date(Date.parse(event.start) + 24 * 60 * 60_000).toISOString();
	const key = calendarKey(calendarId, resourceName);
	const source = createIcs(event);
	const mutation = await withMutationLease(env.NOTES_DB, `caldav:${key}`, async () => {
		const existing = await env.bucket.head(key);
		if (existing !== null) {
			const existingBody = await env.bucket.get(key, { onlyIf: { etagMatches: existing.etag } });
			if (existingBody === null || !('body' in existingBody)) {
				return jsonError('PRECONDITION_FAILED', 'The event changed concurrently', 412);
			}
			if (existingBody.size > MAX_ICS_BYTES) {
				await cancelBody(existingBody.body);
				return jsonError('CONFLICT', 'The existing calendar resource cannot be edited', 409);
			}
			try {
				const storedEvent = parseIcs(await existingBody.text(), calendarId);
				if (isComplexCalendarEvent(storedEvent)) {
					return jsonError('CONFLICT', 'Complex recurring resources must be edited through CalDAV', 409);
				}
				if (storedEvent.uid !== uid) {
					return jsonError('CONFLICT', 'The resource name belongs to a different event', 409);
				}
			} catch {
				return jsonError('CONFLICT', 'The existing calendar resource cannot be edited', 409);
			}
		}
		if (existing !== null && expectedEtag === null) {
			return jsonError('CONFLICT', 'An ETag is required to update an existing event', 409);
		}
		if (existing === null && expectedEtag !== null) {
			return jsonError('PRECONDITION_FAILED', 'The event no longer exists', 412);
		}
		const onlyIf = new Headers(existing === null ? { 'If-None-Match': '*' } : { 'If-Match': expectedEtag! });
		const written = await env.bucket.put(key, source, {
			onlyIf,
			httpMetadata: { contentType: 'text/calendar; charset=utf-8' },
			customMetadata: calendarEventMetadata(event),
		});
		if (written === null) return jsonError('PRECONDITION_FAILED', 'The event changed concurrently', 412);
		await bumpCalendarCtag(env.bucket, calendarId);
		event.etag = written.httpEtag;
		return jsonData(event, { status: existing ? 200 : 201 });
	});
	return mutation.acquired ? mutation.value : jsonError('CONFLICT', 'Calendar event is busy; retry the request', 409);
}

async function deleteEvent(request: Request, env: Env, calendarId: string, uid: string): Promise<Response> {
	if (!validEventUid(uid)) return jsonError('BAD_REQUEST', 'Invalid event UID');
	const expectedEtag = request.headers.get('If-Match');
	if (!expectedEtag) return jsonError('CONFLICT', 'If-Match is required to delete an event', 409);
	if (expectedEtag.length > 200 || CONTROL_CHARACTERS.test(expectedEtag)) {
		return jsonError('BAD_REQUEST', 'Invalid event ETag');
	}
	const requestedResourceName = new URL(request.url).searchParams.get('resourceName');
	const resourceName = requestedResourceName ?? (SAFE_EVENT_UID_FILENAME.test(uid) ? `${uid}.ics` : null);
	if (resourceName === null) {
		return jsonError('BAD_REQUEST', 'resourceName is required for this event UID');
	}
	if (!validEventResourceName(resourceName)) return jsonError('BAD_REQUEST', 'Invalid event resource name');
	const key = calendarKey(calendarId, resourceName);
	const mutation = await withMutationLease(env.NOTES_DB, `caldav:${key}`, async () => {
		const conditional = await env.bucket.get(key, { onlyIf: new Headers({ 'If-Match': expectedEtag }) });
		if (conditional === null) return jsonError('NOT_FOUND', 'Event not found', 404);
		if (!('body' in conditional)) return jsonError('PRECONDITION_FAILED', 'The event changed concurrently', 412);
		if (conditional.size > MAX_ICS_BYTES) {
			await cancelBody(conditional.body);
			return jsonError('CONFLICT', 'The calendar resource cannot be deleted through the JSON API', 409);
		}
		try {
			if (parseIcs(await conditional.text(), calendarId).uid !== uid) {
				return jsonError('CONFLICT', 'The resource name belongs to a different event', 409);
			}
		} catch {
			return jsonError('CONFLICT', 'The calendar resource cannot be deleted through the JSON API', 409);
		}
		const current = await env.bucket.head(key);
		if (current?.etag !== conditional.etag) {
			return jsonError('PRECONDITION_FAILED', 'The event changed concurrently', 412);
		}
		await env.bucket.delete(key);
		await bumpCalendarCtag(env.bucket, calendarId);
		return jsonData({ deleted: true });
	});
	return mutation.acquired ? mutation.value : jsonError('CONFLICT', 'Calendar event is busy; retry the request', 409);
}

export async function handleApi(request: Request, env: Env, session: SessionContext | null = null): Promise<Response> {
	let bodyHandedToR2 = false;
	try {
		return await (async () => {
			const url = new URL(request.url);
			const path = url.pathname.slice('/api/v1'.length);
			if (path === '/health') {
				if (request.method === 'GET') return jsonData({ status: 'ok' });
				return methodNotAllowed(['GET']);
			}
			if (path === '/auth/login') {
				if (request.method !== 'POST') return methodNotAllowed(['POST']);
				try {
					const retryAfter = await loginRetryAfter(request, env);
					if (retryAfter > 0) {
						const response = jsonError('RATE_LIMITED', 'Too many login attempts. Try again later.', 429);
						response.headers.set('Retry-After', String(retryAfter));
						return response;
					}
				} catch (error) {
					console.error('Login rate-limit check failed', error);
					return jsonError('INTERNAL_ERROR', 'Session database is unavailable', 500);
				}
				const credentials = await readObjectBody(request, 8 * 1024);
				if (
					credentials instanceof Response ||
					typeof credentials.username !== 'string' ||
					typeof credentials.password !== 'string' ||
					credentials.username.length > 200 ||
					credentials.password.length > 1_024 ||
					!verifyCredentials(credentials.username, credentials.password, env)
				) {
					if (credentials instanceof Response) return credentials;
					let retryAfter: number;
					try {
						retryAfter = await recordLoginFailure(request, env);
					} catch (error) {
						console.error('Login failure could not be recorded', error);
						return jsonError('INTERNAL_ERROR', 'Session database is unavailable', 500);
					}
					if (retryAfter > 0) {
						const response = jsonError('RATE_LIMITED', 'Too many login attempts. Try again later.', 429);
						response.headers.set('Retry-After', String(retryAfter));
						return response;
					}
					return jsonError('UNAUTHORIZED', 'Invalid username or password', 401);
				}
				try {
					await clearLoginFailures(request, env);
					const created = await createSession(request, env);
					return jsonData(
						{ token: created.token, expiresAt: created.expiresAt },
						{
							headers: {
								'Set-Cookie': sessionCookie(created.token),
							},
						},
					);
				} catch (error) {
					console.error('Session creation failed', error);
					return jsonError(
						'INTERNAL_ERROR',
						error instanceof DatabaseSetupError ? 'Session database is unavailable' : 'Unable to create a session',
						500,
					);
				}
			}
			if (path === '/auth/logout') {
				if (request.method !== 'POST') return methodNotAllowed(['POST']);
				await revokeRequestSession(request, env);
				return jsonData(
					{ loggedOut: true },
					{ headers: { 'Set-Cookie': sessionCookie('', 0), 'Clear-Site-Data': '"cache"' } },
				);
			}
			if (path === '/auth/devices') {
				if (request.method !== 'GET') return methodNotAllowed(['GET']);
				if (session) return jsonData(await listSessions(env, session.id, session.userId));
			}
			const deviceMatch = path.match(/^\/auth\/devices\/([^/]+)$/);
			if (deviceMatch) {
				if (request.method !== 'DELETE') return methodNotAllowed(['DELETE']);
				if (!session) return jsonError('UNAUTHORIZED', 'Authentication required', 401);
				if (!isUuid(deviceMatch[1])) return jsonError('BAD_REQUEST', 'Invalid device session ID');
				const deleted = await revokeSession(env, deviceMatch[1], session.userId);
				if (!deleted) return jsonError('NOT_FOUND', 'Device session not found', 404);
				const current = deviceMatch[1] === session.id;
				return jsonData(
					{ deleted: true, current },
					current ? { headers: { 'Set-Cookie': sessionCookie('', 0) } } : undefined,
				);
			}
			if (path === '/fs') {
				if (request.method === 'GET') return listFiles(url, env);
				if (request.method === 'DELETE') {
					const filePath = normalizePath(url.searchParams.get('path'));
					if (!filePath) return jsonError('BAD_REQUEST', 'A path is required');
					return davMutation(request, env, 'DELETE', filePath);
				}
				return methodNotAllowed(['GET', 'DELETE']);
			}
			if (path === '/fs/content') {
				if (request.method === 'GET') return getContent(request, url, env);
				if (request.method === 'PUT') {
					const filePath = normalizePath(url.searchParams.get('path'));
					if (!filePath) return jsonError('BAD_REQUEST', 'A file path is required');
					bodyHandedToR2 = true;
					return await davMutation(request, env, 'PUT', filePath);
				}
				return methodNotAllowed(['GET', 'PUT']);
			}
			if (path === '/bookmarks') {
				if (request.method === 'GET') return getBookmarks(env);
				return methodNotAllowed(['GET']);
			}
			if (path === '/fs/mkdir') {
				if (request.method !== 'POST') return methodNotAllowed(['POST']);
				const body = await readObjectBody(request, 16 * 1024);
				if (body instanceof Response) return body;
				const filePath = normalizePath(typeof body.path === 'string' ? body.path : null);
				if (!filePath) return jsonError('BAD_REQUEST', 'A directory path is required');
				return davMutation(request, env, 'MKCOL', filePath);
			}
			if (path === '/fs/move') {
				if (request.method !== 'POST') return methodNotAllowed(['POST']);
				const body = await readObjectBody(request, 16 * 1024);
				if (body instanceof Response) return body;
				const from = normalizePath(typeof body.from === 'string' ? body.from : null);
				const to = normalizePath(typeof body.to === 'string' ? body.to : null);
				if (!from || !to) return jsonError('BAD_REQUEST', 'from and to paths are required');
				if (body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
					return jsonError('BAD_REQUEST', 'overwrite must be a boolean');
				}
				return davMutation(request, env, 'MOVE', from, {
					Destination: pathUrl(to),
					// Destructive replacement is opt-in. Omitted values must preserve the
					// destination so a partial or older client request cannot erase it.
					Overwrite: body.overwrite === true ? 'T' : 'F',
				});
			}
			if (path === '/calendars') {
				if (request.method === 'GET') return listCalendars(env);
				return methodNotAllowed(['GET']);
			}
			const eventsMatch = path.match(/^\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
			if (eventsMatch) {
				let calendarId: string;
				let uid: string | undefined;
				try {
					calendarId = decodeURIComponent(eventsMatch[1]);
					uid = eventsMatch[2] ? decodeURIComponent(eventsMatch[2]) : undefined;
				} catch {
					return jsonError('BAD_REQUEST', 'Invalid calendar path');
				}
				if (!/^[A-Za-z0-9._-]{1,100}$/.test(calendarId)) return jsonError('BAD_REQUEST', 'Invalid calendar ID');
				if (!uid && request.method === 'GET') return listEvents(url, env, calendarId);
				if (!uid && request.method === 'POST') return putEvent(request, env, calendarId);
				if (uid && request.method === 'DELETE') return deleteEvent(request, env, calendarId, uid);
				return methodNotAllowed(uid ? ['DELETE'] : ['GET', 'POST']);
			}
			return jsonError('NOT_FOUND', 'API endpoint not found', 404);
		})();
	} finally {
		// JSON endpoints either consume their input or reject it. The sole exception
		// is the file-content PUT, whose stream ownership is transferred to R2.
		if (!bodyHandedToR2) await cancelBody(request.body);
	}
}
