import {
	isRecord,
	isUuid,
	mapConcurrent,
	readJsonBody,
	type BookmarkHub,
	type BookmarkNode,
	type CalendarEvent,
	type CalendarSummary,
	type FileEntry,
} from '@r2-webdav/shared-types';
import { Lunar } from 'lunar-typescript';
import type { Env } from '../env';
import {
	createSession,
	clearLoginFailures,
	DatabaseSetupError,
	loginRetryAfter,
	listSessions,
	revokeRequestSession,
	revokeSession,
	recordLoginFailure,
	sessionCookie,
	type SessionContext,
	verifyCredentials,
} from '../auth';
import { handleWebDav } from '../webdav';
import { calendarEventMetadata, calendarEventMetadataOverlaps, createIcs, parseIcs } from '../shared/ical';
import { errorFromStatus, jsonData, jsonError, methodNotAllowed } from '../shared/http';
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
const MAX_ICS_BYTES = 1024 * 1024;

async function readObjectBody(
	request: Request,
	maxBytes = MAX_JSON_BYTES,
): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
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
	for (const name of ['If-Match', 'If-None-Match', 'If', 'Lock-Token', 'Content-Type']) {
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
	);
	if (!response.ok) return errorFromStatus(response.status, (await response.text()) || 'File operation failed');
	return jsonData({ status: response.status }, { status: response.status === 204 ? 200 : response.status });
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
	if (!('body' in object)) return jsonError('PRECONDITION_FAILED', 'File precondition failed', 412);
	if (object.customMetadata?.resourcetype === '<collection />') return jsonError('BAD_REQUEST', 'Path is a directory');
	if (url.searchParams.get('download') === '1') {
		const rangeOffset = object.range && 'offset' in object.range ? (object.range.offset ?? 0) : 0;
		const rangeLength = object.range && 'length' in object.range ? (object.range.length ?? object.size) : object.size;
		const fileName = path.split('/').at(-1)!;
		return new Response(object.body, {
			status: request.headers.has('Range') && object.range ? 206 : 200,
			headers: {
				'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
				'Content-Length': String(rangeLength),
				ETag: object.httpEtag,
				'Accept-Ranges': 'bytes',
				...(object.range
					? { 'Content-Range': `bytes ${rangeOffset}-${rangeOffset + rangeLength - 1}/${object.size}` }
					: {}),
				'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
				'Content-Security-Policy': "sandbox; default-src 'none'",
			},
		});
	}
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
	if (object.size > 5 * 1024 * 1024) return jsonError('PAYLOAD_TOO_LARGE', 'Bookmark backup is too large', 413);
	try {
		const value = JSON.parse(await object.text()) as unknown;
		if (!isRecord(value) || typeof value.version !== 'string' || !Array.isArray(value.nodes)) {
			return jsonError('BAD_REQUEST', 'Invalid bookmark backup format', 400);
		}
		let nodeCount = 0;
		const validateNodes = (nodes: unknown[], depth: number): nodes is BookmarkNode[] => {
			if (depth > 20) return false;
			for (const node of nodes) {
				nodeCount += 1;
				if (
					nodeCount > 5_000 ||
					!isRecord(node) ||
					typeof node.id !== 'string' ||
					typeof node.title !== 'string' ||
					typeof node.dateModified !== 'number' ||
					(node.url !== undefined && typeof node.url !== 'string') ||
					(node.children !== undefined && (!Array.isArray(node.children) || !validateNodes(node.children, depth + 1)))
				)
					return false;
			}
			return true;
		};
		if (!validateNodes(value.nodes, 0)) return jsonError('BAD_REQUEST', 'Invalid bookmark backup format', 400);
		const bookmarkHub: BookmarkHub = {
			version: value.version.slice(0, 100),
			uniqueId: typeof value.uniqueId === 'string' ? value.uniqueId.slice(0, 200) : '',
			nodes: value.nodes,
			...(typeof value.sha === 'string' ? { sha: value.sha.slice(0, 200) } : {}),
		};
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
		if (calendars.length + candidates.length > MAX_CALENDAR_OBJECTS)
			return jsonError('PAYLOAD_TOO_LARGE', 'Too many calendars to list', 413);
		calendars.push(
			...(await mapConcurrent(candidates, R2_READ_CONCURRENCY, async (object) => {
				const id = object.key.split('/').at(-1)!;
				const meta = await readCalendarMeta(env.bucket, id);
				return {
					id,
					displayName: meta?.displayName ?? id,
					color: meta?.color ?? '#10a37f',
					ctag: meta?.ctag ?? object.customMetadata?.ctag ?? '1',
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
			fromTime >= toTime ||
			toTime - fromTime > MAX_CALENDAR_RANGE_MS)
	) {
		return jsonError('BAD_REQUEST', 'Calendar range must be valid and no longer than five years');
	}
	const overlaps = (event: CalendarEvent) => Date.parse(event.end) > fromTime && Date.parse(event.start) < toTime;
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
	const eventObjects = objects.filter(
		(object) =>
			object.key.endsWith('.ics') &&
			object.size <= MAX_ICS_BYTES &&
			calendarEventMetadataOverlaps(object.customMetadata, fromTime, toTime) !== false,
	);
	const parsedEvents = await mapConcurrent(eventObjects, R2_READ_CONCURRENCY, async (object) => {
		const body = await env.bucket.get(object.key);
		if (body === null) return [];
		try {
			const event = parseIcs(await body.text(), calendarId);
			event.etag = object.httpEtag;
			if (event.recurrence === 'yearly') return recurringInstances(event);
			return overlaps(event) ? [event] : [];
		} catch {
			// Malformed third-party resources remain accessible through CalDAV but are omitted from JSON views.
			return [];
		}
	});
	events.push(...parsedEvents.flat());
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
		!Number.isFinite(Date.parse(input.start)) ||
		!Number.isFinite(Date.parse(input.end)) ||
		Date.parse(input.end) <= Date.parse(input.start)
	) {
		return jsonError('BAD_REQUEST', 'Event dates are invalid');
	}
	if (input.uid !== undefined && typeof input.uid !== 'string') return jsonError('BAD_REQUEST', 'Invalid event UID');
	const uid = input.uid?.trim() || crypto.randomUUID();
	if (!/^[A-Za-z0-9._@-]{1,200}$/.test(uid))
		return jsonError('BAD_REQUEST', 'Event UID contains unsupported characters');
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
	if (event.kind === 'birthday') event.end = new Date(Date.parse(event.start) + 24 * 60 * 60_000).toISOString();
	const key = calendarKey(calendarId, `${uid}.ics`);
	const existing = await env.bucket.head(key);
	await env.bucket.put(key, createIcs(event), {
		httpMetadata: { contentType: 'text/calendar; charset=utf-8' },
		customMetadata: calendarEventMetadata(event),
	});
	await bumpCalendarCtag(env.bucket, calendarId);
	return jsonData(event, { status: existing ? 200 : 201 });
}

async function deleteEvent(env: Env, calendarId: string, uid: string): Promise<Response> {
	if (!/^[A-Za-z0-9._@-]{1,200}$/.test(uid)) return jsonError('BAD_REQUEST', 'Invalid event UID');
	const key = calendarKey(calendarId, `${uid}.ics`);
	if ((await env.bucket.head(key)) === null) return jsonError('NOT_FOUND', 'Event not found', 404);
	await env.bucket.delete(key);
	await bumpCalendarCtag(env.bucket, calendarId);
	return jsonData({ deleted: true });
}

export async function handleApi(request: Request, env: Env, session: SessionContext | null = null): Promise<Response> {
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
		return jsonData({ loggedOut: true }, { headers: { 'Set-Cookie': sessionCookie('', 0) } });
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
			return davMutation(request, env, 'PUT', filePath);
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
		return davMutation(request, env, 'MOVE', from, {
			Destination: pathUrl(to),
			Overwrite: body.overwrite === false ? 'F' : 'T',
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
		if (uid && request.method === 'DELETE') return deleteEvent(env, calendarId, uid);
		return methodNotAllowed(uid ? ['DELETE'] : ['GET', 'POST']);
	}
	return jsonError('NOT_FOUND', 'API endpoint not found', 404);
}
