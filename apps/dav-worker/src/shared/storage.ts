import { CALDAV_ROOT, FILE_ROOT } from '../env';

const encoder = new TextEncoder();
const MAX_FILE_KEY_BYTES = 1024;
export const R2_READ_CONCURRENCY = 12;

export async function ensureStorage(bucket: R2Bucket): Promise<void> {
	const calendarRoot = `${CALDAV_ROOT}/calendars`;
	const defaultCalendar = `${calendarRoot}/default`;
	const [fileRootObject, calendarRootObject, defaultCalendarObject] = await Promise.all([
		bucket.head(FILE_ROOT),
		bucket.head(calendarRoot),
		bucket.head(defaultCalendar),
	]);
	const writes: Promise<unknown>[] = [];
	if (fileRootObject === null)
		writes.push(bucket.put(FILE_ROOT, new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } }));
	if (calendarRootObject === null)
		writes.push(bucket.put(calendarRoot, new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } }));
	if (defaultCalendarObject === null) {
		writes.push(
			bucket.put(defaultCalendar, new Uint8Array(), {
				customMetadata: {
					resourcetype: '<collection /><calendar xmlns="urn:ietf:params:xml:ns:caldav"/>',
					ctag: '1',
				},
			}),
			writeCalendarMeta(bucket, 'default', { displayName: 'My Calendar', color: '#10a37f', ctag: '1' }),
		);
	}
	await Promise.all(writes);
}

export function normalizePath(value: string | null): string | null {
	if (value === null || value.length > 4_096 || value.includes('\0') || value.includes('\\')) return null;
	const path = value.trim().replace(/^\/+|\/+$/g, '');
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
	ctag: string;
}

export async function readCalendarMeta(bucket: R2Bucket, calendarId: string): Promise<CalendarMeta | null> {
	const object = await bucket.get(calendarKey(calendarId, '.meta.json'));
	if (object === null) return null;
	try {
		const value = JSON.parse(await object.text()) as Partial<CalendarMeta>;
		return typeof value.displayName === 'string' && typeof value.color === 'string' && typeof value.ctag === 'string'
			? {
					displayName: value.displayName.slice(0, 200),
					color: value.color.slice(0, 50),
					ctag: value.ctag.slice(0, 100),
				}
			: null;
	} catch {
		return null;
	}
}

export async function writeCalendarMeta(bucket: R2Bucket, calendarId: string, meta: CalendarMeta): Promise<void> {
	await bucket.put(calendarKey(calendarId, '.meta.json'), JSON.stringify(meta), {
		httpMetadata: { contentType: 'application/json' },
	});
}

export async function bumpCalendarCtag(bucket: R2Bucket, calendarId: string): Promise<string> {
	const calendar = await bucket.get(calendarKey(calendarId));
	if (calendar === null) throw new Error('Calendar not found');
	const ctag = String(Date.now());
	await bucket.put(calendar.key, calendar.body, {
		httpMetadata: calendar.httpMetadata,
		customMetadata: { ...calendar.customMetadata, ctag },
	});
	const oldMeta = await readCalendarMeta(bucket, calendarId);
	await writeCalendarMeta(bucket, calendarId, {
		displayName: oldMeta?.displayName ?? calendarId,
		color: oldMeta?.color ?? '#10a37f',
		ctag,
	});
	return ctag;
}

export async function listAll(bucket: R2Bucket, prefix: string, limit = Number.POSITIVE_INFINITY): Promise<R2Object[]> {
	const result: R2Object[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({
			prefix,
			cursor,
			include: ['httpMetadata', 'customMetadata'],
		});
		result.push(...page.objects);
		if (result.length >= limit) return result.slice(0, limit);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return result;
}
