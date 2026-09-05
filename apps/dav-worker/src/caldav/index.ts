import type { Env } from '../env';
import { mapConcurrent, readTextBody } from '@r2-webdav/shared-types';
import { DOMParser, type Document, type Element } from '@xmldom/xmldom';
import {
	bumpCalendarCtag,
	calendarKey,
	listAll,
	R2_READ_CONCURRENCY,
	readCalendarMeta,
	writeCalendarMeta,
} from '../shared/storage';
import { cancelBody, escapeXml, failedReadIsNotModified } from '../shared/http';
import { calendarEventMetadata, calendarEventMetadataOverlaps, parseIcs } from '../shared/ical';
import { MutationLeaseLostError, withMutationLease } from '../shared/lease';

const DAV_METHODS = ['OPTIONS', 'PROPFIND', 'REPORT', 'MKCALENDAR', 'GET', 'HEAD', 'PUT', 'DELETE'];
const XML_HEADERS = { 'Content-Type': 'application/xml; charset=utf-8' };
const MAX_XML_BODY_BYTES = 1024 * 1024;
const MAX_CALENDAR_OBJECTS = 10_000;
const MAX_CALENDAR_LIST_OBJECTS = 500;
const MAX_REPORT_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REPORT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_REPORT_HREFS = 1_000;
const MAX_REPORT_READ_OBJECTS = 400;
const MAX_CALENDAR_RANGE_MS = 5 * 366 * 24 * 60 * 60_000;
const encoder = new TextEncoder();

async function runCalendarMutation(env: Env, key: string, operation: () => Promise<Response>): Promise<Response> {
	try {
		const result = await withMutationLease(env.NOTES_DB, `caldav:${key}`, operation);
		return result.acquired
			? result.value
			: new Response('Calendar resource is busy', { status: 503, headers: { 'Retry-After': '1' } });
	} catch (error) {
		if (error instanceof MutationLeaseLostError) {
			return new Response('Calendar resource lease was lost', {
				status: 503,
				headers: { 'Retry-After': '1' },
			});
		}
		throw error;
	}
}

/**
 * Add range hints to a legacy object without allowing the maintenance write to
 * replace a newer CalDAV PUT. R2 ETags are content based, so rewriting the same
 * bytes preserves the resource ETag; If-Match makes a concurrent replacement a
 * harmless no-op.
 */
async function backfillEventMetadata(
	env: Env,
	bodyObject: R2ObjectBody,
	source: string,
	event: ReturnType<typeof parseIcs>,
): Promise<void> {
	try {
		await env.bucket.put(bodyObject.key, source, {
			onlyIf: new Headers({ 'If-Match': bodyObject.httpEtag }),
			httpMetadata: bodyObject.httpMetadata,
			customMetadata: { ...bodyObject.customMetadata, ...calendarEventMetadata(event) },
		});
	} catch {
		// Range hints are an optimization. REPORT must not fail if a conditional
		// maintenance write loses a race or storage temporarily rejects it.
	}
}

function calendarHref(id: string): string {
	return `/caldav/default/calendars/${encodeURIComponent(id)}/`;
}

function propResponse(href: string, properties: string, status = 'HTTP/1.1 200 OK'): string {
	return `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop>${properties}</d:prop><d:status>${status}</d:status></d:propstat></d:response>`;
}

function multistatus(responses: string): Response {
	return new Response(
		`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">${responses}</d:multistatus>`,
		{ status: 207, headers: XML_HEADERS },
	);
}

function route(
	pathname: string,
):
	| { type: 'root' | 'principal' | 'home' }
	| { type: 'calendar'; calendarId: string }
	| { type: 'event'; calendarId: string; fileName: string }
	| null {
	if (pathname === '/caldav/' || pathname === '/caldav') return { type: 'root' };
	if (pathname === '/caldav/default/' || pathname === '/caldav/default') return { type: 'principal' };
	if (pathname === '/caldav/default/calendars/' || pathname === '/caldav/default/calendars') return { type: 'home' };
	const match = pathname.match(/^\/caldav\/default\/calendars\/([^/]+)(?:\/([^/]+))?\/?$/);
	if (!match) return null;
	try {
		const calendarId = decodeURIComponent(match[1]);
		if (match[2] && pathname.endsWith('/')) return null;
		return match[2]
			? { type: 'event', calendarId, fileName: decodeURIComponent(match[2]) }
			: { type: 'calendar', calendarId };
	} catch {
		return null;
	}
}

interface ReportRequest {
	requestedNames: Set<string>;
	fromTime: number;
	toTime: number;
	hasRange: boolean;
}

function parseXmlDocument(body: string): Document | null {
	if (!body.trim() || /<!DOCTYPE|<!ENTITY/i.test(body)) return null;
	const errors: string[] = [];
	try {
		const document = new DOMParser({
			onError: (level, message) => {
				if (level !== 'warning') errors.push(message);
			},
		}).parseFromString(body, 'application/xml');
		return errors.length === 0 ? document : null;
	} catch {
		return null;
	}
}

function elements(document: Document, namespace: string, localName: string): Element[] {
	return Array.from(document.getElementsByTagNameNS(namespace, localName)) as Element[];
}

function parseReportRequest(body: string, request: Request, calendarId: string): ReportRequest | null {
	const document = parseXmlDocument(body);
	const root = document?.documentElement;
	if (!document || !root || root.namespaceURI !== 'urn:ietf:params:xml:ns:caldav') return null;
	const rootName = root.localName ?? root.nodeName;
	if (rootName !== 'calendar-query' && rootName !== 'calendar-multiget') return null;
	const hrefElements = elements(document, 'DAV:', 'href');
	if (
		hrefElements.length > MAX_REPORT_HREFS ||
		(rootName === 'calendar-multiget' && hrefElements.length === 0) ||
		(rootName === 'calendar-query' && hrefElements.length > 0)
	) {
		return null;
	}
	const requestedNames = new Set<string>();
	for (const hrefElement of hrefElements) {
		const href = hrefElement.textContent?.trim();
		if (!href) return null;
		try {
			const hrefUrl = new URL(href, request.url);
			const target = hrefUrl.origin === new URL(request.url).origin ? route(hrefUrl.pathname) : null;
			if (
				target?.type !== 'event' ||
				target.calendarId !== calendarId ||
				!/^[A-Za-z0-9._@-]{1,204}\.ics$/.test(target.fileName)
			)
				return null;
			requestedNames.add(target.fileName);
		} catch {
			return null;
		}
	}
	const ranges = elements(document, 'urn:ietf:params:xml:ns:caldav', 'time-range');
	if (ranges.length > 1 || (rootName === 'calendar-multiget' && ranges.length > 0)) return null;
	if (ranges.length === 0) {
		return { requestedNames, fromTime: Number.NEGATIVE_INFINITY, toTime: Number.POSITIVE_INFINITY, hasRange: false };
	}
	const start = ranges[0].getAttribute('start');
	const end = ranges[0].getAttribute('end');
	if (!start || !end || !/^\d{8}T\d{6}Z$/.test(start) || !/^\d{8}T\d{6}Z$/.test(end)) return null;
	const parseRange = (value: string) => {
		const iso = value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
		const time = Date.parse(iso);
		return Number.isFinite(time) && new Date(time).toISOString() === iso.replace('Z', '.000Z') ? time : Number.NaN;
	};
	const fromTime = parseRange(start);
	const toTime = parseRange(end);
	if (
		!Number.isFinite(fromTime) ||
		!Number.isFinite(toTime) ||
		fromTime >= toTime ||
		toTime - fromTime > MAX_CALENDAR_RANGE_MS
	)
		return null;
	return { requestedNames, fromTime, toTime, hasRange: true };
}

function renderCalendarProperties(
	calendarId: string,
	object: R2Object,
	meta: Awaited<ReturnType<typeof readCalendarMeta>>,
): string {
	return [
		'<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>',
		`<d:displayname>${escapeXml(meta?.displayName ?? calendarId)}</d:displayname>`,
		`<cs:getctag>${escapeXml(object.customMetadata?.ctag ?? '1')}</cs:getctag>`,
		`<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>`,
	].join('');
}

async function calendarProperties(env: Env, calendarId: string): Promise<string | null> {
	const object = await env.bucket.head(calendarKey(calendarId));
	if (object === null) return null;
	return renderCalendarProperties(calendarId, object, await readCalendarMeta(env.bucket, calendarId));
}

async function handlePropfind(
	env: Env,
	target: NonNullable<ReturnType<typeof route>>,
	request: Request,
): Promise<Response> {
	const depth = request.headers.get('Depth') ?? '0';
	if (depth !== '0' && depth !== '1') return new Response('Bad Request', { status: 400 });
	const body = await readTextBody(request, MAX_XML_BODY_BYTES);
	if (!body.ok)
		return new Response(body.tooLarge ? 'Payload Too Large' : 'Bad Request', {
			status: body.tooLarge ? 413 : 400,
		});
	if (body.value.trim()) {
		const document = parseXmlDocument(body.value);
		const root = document?.documentElement;
		if (!root || root.namespaceURI !== 'DAV:' || (root.localName ?? root.nodeName) !== 'propfind') {
			return new Response('Bad Request', { status: 400 });
		}
	}
	if (target.type === 'root' || target.type === 'principal') {
		const href = target.type === 'root' ? '/caldav/' : '/caldav/default/';
		return multistatus(
			propResponse(
				href,
				'<d:resourcetype><d:collection/></d:resourcetype><d:displayname>TrueSpace</d:displayname><d:current-user-principal><d:href>/caldav/default/</d:href></d:current-user-principal><c:calendar-home-set><d:href>/caldav/default/calendars/</d:href></c:calendar-home-set>',
			),
		);
	}
	if (target.type === 'home') {
		let responses = propResponse(
			'/caldav/default/calendars/',
			'<d:resourcetype><d:collection/></d:resourcetype><d:displayname>Calendars</d:displayname>',
		);
		let responseBytes = encoder.encode(responses).byteLength;
		if (depth !== '0') {
			let cursor: string | undefined;
			let calendarCount = 0;
			do {
				const page = await env.bucket.list({
					prefix: calendarKey(''),
					delimiter: '/',
					cursor,
					include: ['customMetadata'],
				});
				const calendars = page.objects.filter(
					(object) => object.key.split('/').length === 4 && object.key !== calendarKey(''),
				);
				calendarCount += calendars.length;
				if (calendarCount > MAX_CALENDAR_LIST_OBJECTS) return new Response('Insufficient Storage', { status: 507 });
				const parts = await mapConcurrent(calendars, R2_READ_CONCURRENCY, async (object) => {
					const id = object.key.split('/').at(-1)!;
					const meta = await readCalendarMeta(env.bucket, id);
					return propResponse(calendarHref(id), renderCalendarProperties(id, object, meta));
				});
				for (const part of parts) {
					const bytes = encoder.encode(part).byteLength;
					if (responseBytes + bytes > MAX_REPORT_RESPONSE_BYTES)
						return new Response('Insufficient Storage', { status: 507 });
					responses += part;
					responseBytes += bytes;
				}
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		}
		return multistatus(responses);
	}
	if (target.type === 'calendar') {
		const props = await calendarProperties(env, target.calendarId);
		if (props === null) return new Response('Not Found', { status: 404 });
		let responses = propResponse(calendarHref(target.calendarId), props);
		let responseBytes = encoder.encode(responses).byteLength;
		if (depth !== '0') {
			const objects = await listAll(env.bucket, `${calendarKey(target.calendarId)}/`, MAX_CALENDAR_OBJECTS + 1);
			if (objects.length > MAX_CALENDAR_OBJECTS) return new Response('Insufficient Storage', { status: 507 });
			for (const object of objects) {
				if (!object.key.endsWith('.ics')) continue;
				const fileName = object.key.split('/').at(-1)!;
				const part = propResponse(
					`${calendarHref(target.calendarId)}${encodeURIComponent(fileName)}`,
					`<d:getetag>${escapeXml(object.httpEtag)}</d:getetag><d:getcontenttype>text/calendar; charset=utf-8</d:getcontenttype><d:getcontentlength>${object.size}</d:getcontentlength>`,
				);
				const bytes = encoder.encode(part).byteLength;
				if (responseBytes + bytes > MAX_REPORT_RESPONSE_BYTES)
					return new Response('Insufficient Storage', { status: 507 });
				responses += part;
				responseBytes += bytes;
			}
		}
		return multistatus(responses);
	}
	if (target.type !== 'event') return new Response('Not Found', { status: 404 });
	const object = await env.bucket.head(calendarKey(target.calendarId, target.fileName));
	if (object === null) return new Response('Not Found', { status: 404 });
	return multistatus(
		propResponse(
			`${calendarHref(target.calendarId)}${encodeURIComponent(target.fileName)}`,
			`<d:getetag>${escapeXml(object.httpEtag)}</d:getetag><d:getcontenttype>text/calendar; charset=utf-8</d:getcontenttype><d:getcontentlength>${object.size}</d:getcontentlength>`,
		),
	);
}

async function handleReport(
	env: Env,
	target: NonNullable<ReturnType<typeof route>>,
	request: Request,
): Promise<Response> {
	if (target.type !== 'calendar') return new Response('Method Not Allowed', { status: 405 });
	if ((await env.bucket.head(calendarKey(target.calendarId))) === null)
		return new Response('Not Found', { status: 404 });
	const bodyResult = await readTextBody(request, MAX_XML_BODY_BYTES);
	if (!bodyResult.ok)
		return new Response(bodyResult.tooLarge ? 'Payload Too Large' : 'Bad Request', {
			status: bodyResult.tooLarge ? 413 : 400,
		});
	const reportRequest = parseReportRequest(bodyResult.value, request, target.calendarId);
	if (!reportRequest) return new Response('Bad Request', { status: 400 });
	const { requestedNames, fromTime, toTime, hasRange } = reportRequest;
	let responses = '';
	let responseBytes = 0;
	let candidates: Pick<R2Object, 'key'>[];
	if (requestedNames.size > 0) {
		// A multiget names exact resources. Its cost must depend on the requested
		// objects, including missing ones, rather than the size of the calendar.
		candidates = Array.from(requestedNames, (name) => ({ key: calendarKey(target.calendarId, name) }));
	} else {
		const prefix = `${calendarKey(target.calendarId)}/`;
		const objects = await listAll(env.bucket, prefix, MAX_CALENDAR_OBJECTS + 1);
		if (objects.length > MAX_CALENDAR_OBJECTS) return new Response('Insufficient Storage', { status: 507 });
		const matching = objects.filter((object) => {
			if (!/^[A-Za-z0-9._@-]{1,204}\.ics$/.test(object.key.slice(prefix.length)) || object.size > MAX_XML_BODY_BYTES)
				return false;
			return calendarEventMetadataOverlaps(object.customMetadata, fromTime, toTime) !== false;
		});
		if (matching.reduce((total, object) => total + object.size, 0) > MAX_REPORT_INPUT_BYTES)
			return new Response('Insufficient Storage', { status: 507 });
		candidates = matching;
	}
	if (candidates.length > MAX_REPORT_READ_OBJECTS) return new Response('Insufficient Storage', { status: 507 });
	// Process only one concurrency window at a time so the response limit is
	// enforced before thousands of large calendar bodies can accumulate in RAM.
	// Fetch stream handles concurrently, then validate their current sizes and
	// consume them one at a time. This also closes the list/get size race without
	// materializing a whole window of escaped XML strings.
	let actualInputBytes = 0;
	for (let offset = 0; offset < candidates.length; offset += R2_READ_CONCURRENCY) {
		const fetched = await mapConcurrent(
			candidates.slice(offset, offset + R2_READ_CONCURRENCY),
			R2_READ_CONCURRENCY,
			async (object) => {
				try {
					return { object, bodyObject: await env.bucket.get(object.key), failed: false };
				} catch {
					return { object, bodyObject: null, failed: true };
				}
			},
		);
		const currentBodies = fetched.flatMap(({ bodyObject }) => (bodyObject === null ? [] : [bodyObject]));
		if (fetched.some(({ failed }) => failed)) {
			await Promise.all(currentBodies.map((bodyObject) => cancelBody(bodyObject.body)));
			return new Response('Calendar storage is unavailable', { status: 503 });
		}
		const currentBytes = currentBodies.reduce((total, bodyObject) => total + bodyObject.size, 0);
		if (
			currentBodies.some((bodyObject) => bodyObject.size > MAX_XML_BODY_BYTES) ||
			actualInputBytes + currentBytes > MAX_REPORT_INPUT_BYTES
		) {
			await Promise.all(currentBodies.map((bodyObject) => cancelBody(bodyObject.body)));
			return new Response('Insufficient Storage', { status: 507 });
		}
		actualInputBytes += currentBytes;
		for (let index = 0; index < fetched.length; index += 1) {
			const { object, bodyObject } = fetched[index];
			if (bodyObject === null) {
				if (requestedNames.size > 0) {
					const href = `${calendarHref(target.calendarId)}${encodeURIComponent(object.key.split('/').at(-1)!)}`;
					const missing = `<d:response><d:href>${escapeXml(href)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
					responses += missing;
					responseBytes += encoder.encode(missing).byteLength;
				}
				continue;
			}
			// list() is only a hint: PUT can replace a resource before get(). Range
			// checks and backfills must use metadata and ETags from the returned body.
			const currentOverlap = calendarEventMetadataOverlaps(bodyObject.customMetadata, fromTime, toTime);
			if (hasRange && currentOverlap === false) {
				await cancelBody(bodyObject.body);
				continue;
			}
			let source: string;
			try {
				source = await bodyObject.text();
			} catch {
				await cancelBody(bodyObject.body);
				await Promise.all(
					fetched
						.slice(index + 1)
						.flatMap(({ bodyObject: remaining }) => (remaining === null ? [] : [cancelBody(remaining.body)])),
				);
				return new Response('Calendar storage is unavailable', { status: 503 });
			}
			const needsMetadata = currentOverlap === null;
			if (needsMetadata) {
				try {
					const event = parseIcs(source, target.calendarId);
					await backfillEventMetadata(env, bodyObject, source, event);
					if (hasRange && calendarEventMetadataOverlaps(calendarEventMetadata(event), fromTime, toTime) === false)
						continue;
				} catch {
					if (hasRange) continue;
				}
			}
			const fileName = object.key.split('/').at(-1)!;
			const response = propResponse(
				`${calendarHref(target.calendarId)}${encodeURIComponent(fileName)}`,
				`<d:getetag>${escapeXml(bodyObject.httpEtag)}</d:getetag><c:calendar-data>${escapeXml(source)}</c:calendar-data>`,
			);
			const encodedBytes = encoder.encode(response).byteLength;
			if (responseBytes + encodedBytes > MAX_REPORT_RESPONSE_BYTES) {
				await Promise.all(
					fetched
						.slice(index + 1)
						.flatMap(({ bodyObject: remaining }) => (remaining === null ? [] : [cancelBody(remaining.body)])),
				);
				return new Response('Insufficient Storage', { status: 507 });
			}
			responses += response;
			responseBytes += encodedBytes;
		}
	}
	if (responseBytes > MAX_REPORT_RESPONSE_BYTES) return new Response('Insufficient Storage', { status: 507 });
	return multistatus(responses);
}

export async function handleCalDav(request: Request, env: Env): Promise<Response> {
	try {
		return await (async () => {
			const url = new URL(request.url);
			if (url.pathname === '/.well-known/caldav') {
				return Response.redirect(`${url.origin}/caldav/`, 301);
			}
			const target = route(url.pathname);
			if (target === null) return new Response('Not Found', { status: 404 });
			if ('calendarId' in target && !/^[A-Za-z0-9._-]{1,100}$/.test(target.calendarId)) {
				return new Response('Bad Request', { status: 400 });
			}
			if (target.type === 'event' && !/^[A-Za-z0-9._@-]{1,204}\.ics$/.test(target.fileName)) {
				return new Response('Bad Request', { status: 400 });
			}
			if (request.method === 'OPTIONS') {
				return new Response(null, { headers: { Allow: DAV_METHODS.join(', '), DAV: '1, 2, calendar-access' } });
			}
			if (request.method === 'PROPFIND') return handlePropfind(env, target, request);
			if (request.method === 'REPORT') return handleReport(env, target, request);
			if (request.method === 'MKCALENDAR' && target.type === 'calendar') {
				const calendarObjectKey = calendarKey(target.calendarId);
				return runCalendarMutation(env, calendarObjectKey, async () => {
					if ((await env.bucket.head(calendarObjectKey)) !== null)
						return new Response('Method Not Allowed', { status: 405 });
					// Write the hidden metadata first. If the marker write fails, a retry can
					// safely finish creation; the orphan metadata is never listed as a calendar.
					await writeCalendarMeta(env.bucket, target.calendarId, {
						displayName: target.calendarId,
						color: '#0f6fec',
					});
					const created = await env.bucket.put(calendarObjectKey, new Uint8Array(), {
						onlyIf: new Headers({ 'If-None-Match': '*' }),
						customMetadata: {
							resourcetype: '<collection /><calendar xmlns="urn:ietf:params:xml:ns:caldav"/>',
							ctag: '1',
						},
					});
					if (created === null) return new Response('Method Not Allowed', { status: 405 });
					return new Response(null, { status: 201 });
				});
			}
			if (target.type !== 'event' || !target.fileName.endsWith('.ics'))
				return new Response('Method Not Allowed', { status: 405 });
			const key = calendarKey(target.calendarId, target.fileName);
			if (request.method === 'GET' || request.method === 'HEAD') {
				const object = await env.bucket.get(key, { onlyIf: request.headers });
				if (object === null) return new Response('Not Found', { status: 404 });
				if (!('body' in object))
					return new Response(null, {
						status: failedReadIsNotModified(request) ? 304 : 412,
						headers: { ETag: object.httpEtag, 'Last-Modified': object.uploaded.toUTCString() },
					});
				if (request.method === 'HEAD') await cancelBody(object.body);
				return new Response(request.method === 'HEAD' ? null : object.body, {
					headers: {
						'Content-Type': 'text/calendar; charset=utf-8',
						'Content-Length': String(object.size),
						ETag: object.httpEtag,
						'Last-Modified': object.uploaded.toUTCString(),
					},
				});
			}
			if (request.method === 'PUT') {
				const body = await readTextBody(request, MAX_XML_BODY_BYTES);
				if (!body.ok)
					return new Response(body.tooLarge ? 'Payload Too Large' : 'Bad Request', {
						status: body.tooLarge ? 413 : 400,
					});
				const source = body.value;
				let event: ReturnType<typeof parseIcs>;
				try {
					event = parseIcs(source, target.calendarId);
				} catch {
					return new Response('Invalid iCalendar data', { status: 400 });
				}
				return runCalendarMutation(env, key, async () => {
					if ((await env.bucket.head(calendarKey(target.calendarId))) === null)
						return new Response('Conflict', { status: 409 });
					const existing = await env.bucket.head(key);
					const hasClientPrecondition = ['If-Match', 'If-None-Match', 'If-Unmodified-Since'].some((name) =>
						request.headers.has(name),
					);
					const onlyIf = hasClientPrecondition
						? request.headers
						: existing
							? { etagMatches: existing.etag }
							: new Headers({ 'If-None-Match': '*' });
					const written = await env.bucket.put(key, source, {
						onlyIf,
						httpMetadata: { contentType: 'text/calendar; charset=utf-8' },
						customMetadata: calendarEventMetadata(event),
					});
					if (written === null) return new Response('Precondition Failed', { status: 412 });
					await bumpCalendarCtag(env.bucket, target.calendarId);
					return new Response(null, {
						status: existing ? 204 : 201,
						headers: { Location: url.pathname, ETag: written.httpEtag },
					});
				});
			}
			if (request.method === 'DELETE') {
				return runCalendarMutation(env, key, async () => {
					const existing = await env.bucket.get(key, { onlyIf: request.headers });
					if (existing === null) return new Response('Not Found', { status: 404 });
					if (!('body' in existing)) return new Response('Precondition Failed', { status: 412 });
					await cancelBody(existing.body);
					const current = await env.bucket.head(key);
					if (current?.etag !== existing.etag) return new Response('Precondition Failed', { status: 412 });
					await env.bucket.delete(key);
					await bumpCalendarCtag(env.bucket, target.calendarId);
					return new Response(null, { status: 204 });
				});
			}
			return new Response('Method Not Allowed', { status: 405, headers: { Allow: DAV_METHODS.join(', ') } });
		})();
	} finally {
		// CalDAV never streams the request body into R2: PUT/REPORT/PROPFIND parse
		// it first, so every success and early-return path can release input safely.
		await cancelBody(request.body);
	}
}
