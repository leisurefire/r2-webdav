import { CALDAV_ROOT, FILE_ROOT } from '../env';
import { cancelBody } from './http';

const encoder = new TextEncoder();
const MAX_FILE_KEY_BYTES = 1024;
const MAX_CALENDAR_META_BYTES = 4 * 1024;
const STORAGE_INITIALIZATIONS = new WeakMap<R2Bucket, Promise<void>>();
export const R2_READ_CONCURRENCY = 12;

export async function ensureStorage(bucket: R2Bucket): Promise<void> {
	const pending = STORAGE_INITIALIZATIONS.get(bucket);
	if (pending) return pending;
	const initialization = initializeStorage(bucket).catch((error) => {
		STORAGE_INITIALIZATIONS.delete(bucket);
		throw error;
	});
	STORAGE_INITIALIZATIONS.set(bucket, initialization);
	return initialization;
}

/** Invalidate the isolate-local bootstrap cache after an administrative reset. */
export function invalidateStorageInitialization(bucket: R2Bucket): void {
	STORAGE_INITIALIZATIONS.delete(bucket);
}

async function initializeStorage(bucket: R2Bucket): Promise<void> {
	const calendarRoot = `${CALDAV_ROOT}/calendars`;
	const defaultCalendar = `${calendarRoot}/default`;
	const defaultCalendarMeta = `${defaultCalendar}/.meta.json`;
	const [fileRootObject, calendarRootObject, defaultCalendarObject, defaultCalendarMetaObject] = await Promise.all([
		bucket.head(FILE_ROOT),
		bucket.head(calendarRoot),
		bucket.head(defaultCalendar),
		bucket.head(defaultCalendarMeta),
	]);
	const writes: Promise<unknown>[] = [];
	if (fileRootObject === null)
		writes.push(
			bucket.put(FILE_ROOT, new Uint8Array(), {
				onlyIf: new Headers({ 'If-None-Match': '*' }),
				customMetadata: { resourcetype: '<collection />' },
			}),
		);
	if (calendarRootObject === null)
		writes.push(
			bucket.put(calendarRoot, new Uint8Array(), {
				onlyIf: new Headers({ 'If-None-Match': '*' }),
				customMetadata: { resourcetype: '<collection />' },
			}),
		);
	if (defaultCalendarObject === null) {
		writes.push(
			bucket.put(defaultCalendar, new Uint8Array(), {
				onlyIf: new Headers({ 'If-None-Match': '*' }),
				customMetadata: {
					resourcetype: '<collection /><calendar xmlns="urn:ietf:params:xml:ns:caldav"/>',
					ctag: '1',
				},
			}),
		);
	}
	if (defaultCalendarMetaObject === null)
		writes.push(
			writeCalendarMeta(
				bucket,
				'default',
				{ displayName: 'My Calendar', color: '#10a37f' },
				new Headers({ 'If-None-Match': '*' }),
			),
		);
	await Promise.all(writes);
}

export function normalizePath(value: string | null): string | null {
	if (
		value === null ||
		value.length > 4_096 ||
		value !== value.trim() ||
		/[\u0000-\u001F\u007F-\u009F]/.test(value) ||
		value.includes('\\') ||
		/^\/{2,}/.test(value) ||
		/\/{2,}$/.test(value)
	)
		return null;
	const path = value.replace(/^\/+|\/+$/g, '');
	const segments = path === '' ? [] : path.split('/');
	if (
		segments.some(
			(segment) =>
				segment === '' ||
				segment === '.' ||
				segment === '..' ||
				segment.length > 255 ||
				encoder.encode(segment).byteLength > 255,
		) ||
		encoder.encode(path === '' ? FILE_ROOT : `${FILE_ROOT}/${path}`).byteLength > MAX_FILE_KEY_BYTES
	)
		return null;
	return segments.join('/');
}

export function fileKey(path: string): string {
	return path === '' ? FILE_ROOT : `${FILE_ROOT}/${path}`;
}

export function calendarKey(calendarId: string, suffix = ''): string {
	const base = `${CALDAV_ROOT}/calendars/${calendarId}`;
	return suffix ? `${base}/${suffix}` : base;
}

export interface CalendarMeta {
	displayName: string;
	color: string;
}

export async function readCalendarMeta(bucket: R2Bucket, calendarId: string): Promise<CalendarMeta | null> {
	const object = await bucket.get(calendarKey(calendarId, '.meta.json'));
	if (object === null) return null;
	if (object.size > MAX_CALENDAR_META_BYTES) {
		await cancelBody(object.body);
		return null;
	}
	try {
		const value = JSON.parse(await object.text()) as Partial<CalendarMeta>;
		return typeof value.displayName === 'string' && typeof value.color === 'string'
			? {
					displayName: value.displayName.slice(0, 200),
					color: value.color.slice(0, 50),
				}
			: null;
	} catch {
		return null;
	}
}

export async function writeCalendarMeta(
	bucket: R2Bucket,
	calendarId: string,
	meta: CalendarMeta,
	onlyIf?: Headers,
): Promise<void> {
	await bucket.put(calendarKey(calendarId, '.meta.json'), JSON.stringify(meta), {
		httpMetadata: { contentType: 'application/json' },
		...(onlyIf ? { onlyIf } : {}),
	});
}

export async function bumpCalendarCtag(bucket: R2Bucket, calendarId: string): Promise<string> {
	const key = calendarKey(calendarId);
	let lastError: unknown;
	for (let attempt = 0; attempt < 12; attempt += 1) {
		const calendar = await bucket.head(key);
		if (calendar === null) throw new Error('Calendar not found');
		// Put a unique value in the marker body as well as metadata. R2 ETags are
		// content-based, so this makes the conditional write a real compare-and-swap.
		const ctag = `${Date.now()}-${crypto.randomUUID()}`;
		try {
			const written = await bucket.put(key, ctag, {
				onlyIf: { etagMatches: calendar.etag },
				httpMetadata: calendar.httpMetadata,
				customMetadata: { ...calendar.customMetadata, ctag },
			});
			if (written !== null) return ctag;
		} catch (error) {
			lastError = error;
		}
		// This head happens after the event mutation and after our failed CAS. If
		// another writer changed the marker in that interval, its new ctag already
		// invalidates every client cache that could have missed our event mutation.
		// Treat that as safe convergence rather than returning a false 500 after
		// the event body has already committed.
		try {
			const current = await bucket.head(key);
			const concurrentCtag = current?.customMetadata?.ctag;
			if (
				current &&
				current.etag !== calendar.etag &&
				concurrentCtag &&
				concurrentCtag !== calendar.customMetadata?.ctag
			) {
				return concurrentCtag;
			}
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error('Unable to update calendar ctag');
}

export async function listAll(bucket: R2Bucket, prefix: string, limit = Number.POSITIVE_INFINITY): Promise<R2Object[]> {
	const result: R2Object[] = [];
	let cursor: string | undefined;
	do {
		const remaining = Number.isFinite(limit) ? Math.max(1, limit - result.length) : undefined;
		const page = await bucket.list({
			prefix,
			cursor,
			...(remaining === undefined ? {} : { limit: Math.min(1_000, remaining) }),
			include: ['httpMetadata', 'customMetadata'],
		});
		result.push(...page.objects);
		if (result.length >= limit) return result.slice(0, limit);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return result;
}
