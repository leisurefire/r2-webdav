export const FILE_STORAGE_ROOT = 'fs/default';
const fileNameEncoder = new TextEncoder();

/** Validate one decoded R2 file-path component; URL decoding belongs to the protocol adapter. */
export function validFilePathSegment(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 255 &&
		value !== '.' &&
		value !== '..' &&
		!/[\/\\\u0000-\u001f\u007f-\u009f]/.test(value) &&
		fileNameEncoder.encode(value).byteLength <= 255
	);
}

export type ApiErrorCode =
	| 'BAD_REQUEST'
	| 'PAYLOAD_TOO_LARGE'
	| 'RATE_LIMITED'
	| 'UNAUTHORIZED'
	| 'FORBIDDEN'
	| 'NOT_FOUND'
	| 'METHOD_NOT_ALLOWED'
	| 'CONFLICT'
	| 'LOCKED'
	| 'PRECONDITION_FAILED'
	| 'INTERNAL_ERROR';

export type ApiSuccess<T> = { ok: true; data: T };
export type ApiFailure = { ok: false; error: { code: ApiErrorCode; message: string } };
export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_REFRESH_INTERVAL_MS = 5 * 60_000;

export function sessionCookie(token: string, maxAge = SESSION_TTL_SECONDS): string {
	return `r2_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isSessionToken(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const separator = value.indexOf('.');
	return (
		separator > 0 &&
		value.indexOf('.', separator + 1) < 0 &&
		isUuid(value.slice(0, separator)) &&
		/^[A-Za-z0-9_-]{43}$/.test(value.slice(separator + 1))
	);
}

/** An explicit Bearer credential takes precedence, including when it is malformed. */
export function getRequestToken(request: Request): string | null {
	const authorization = request.headers.get('Authorization');
	if (authorization && BEARER_SCHEME.test(authorization)) {
		const token = /^Bearer +([^\s]+)$/i.exec(authorization)?.[1];
		return isSessionToken(token) ? token : null;
	}
	const cookie = request.headers.get('Cookie')?.match(/(?:^|;\s*)r2_session=([^;]+)/);
	if (!cookie) return null;
	try {
		const token = decodeURIComponent(cookie[1]);
		return isSessionToken(token) ? token : null;
	} catch {
		return null;
	}
}

// HTTP authentication scheme names are case-insensitive. Keep credential
// selection and the cookie-origin exemption on the same boundary.
const BEARER_SCHEME = /^Bearer(?:\s|$)/i;

export function requestOriginAllowed(request: Request, allowedOrigins?: ReadonlySet<string>): boolean {
	const origin = request.headers.get('Origin');
	if (!origin || origin === 'null') return false;
	// Exact serialized origins also reject userinfo, paths, suffixes and multiple values.
	try {
		if (new URL(origin).origin !== origin) return false;
		return origin === new URL(request.url).origin || (allowedOrigins?.has(origin) ?? false);
	} catch {
		return false;
	}
}

/** The same cookie boundary applies to JSON, WebDAV, CalDAV and Pages mutations. */
export function cookieMutationAllowed(request: Request, allowedOrigins?: ReadonlySet<string>): boolean {
	if (['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'REPORT'].includes(request.method)) return true;
	if (BEARER_SCHEME.test(request.headers.get('Authorization') ?? '')) return true;
	if (!/(?:^|;\s*)r2_session=/.test(request.headers.get('Cookie') ?? '')) return true;
	return requestOriginAllowed(request, allowedOrigins);
}

export async function sessionTokenHash(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
	return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Run async work with a fixed concurrency ceiling while preserving input order. */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new RangeError('concurrency must be a positive safe integer');
	}
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	let failed = false;
	let firstError: unknown;
	const run = async () => {
		while (!failed && nextIndex < items.length) {
			const index = nextIndex;
			nextIndex += 1;
			try {
				results[index] = await worker(items[index], index);
			} catch (error) {
				if (!failed) {
					failed = true;
					firstError = error;
				}
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, run));
	if (failed) throw firstError;
	return results;
}

export type BodyReadResult<T> = { ok: true; value: T } | { ok: false; tooLarge: boolean };

type BodySource = Pick<Request, 'body' | 'headers'>;

/** Release an unused stream without replacing the original response on cleanup failure. */
export async function cancelBody(body: ReadableStream | null | undefined): Promise<void> {
	try {
		await body?.cancel();
	} catch {
		// A body already locked or failed by the runtime cannot be cancelled here.
	}
}

async function rejectBody(source: BodySource, tooLarge: boolean): Promise<BodyReadResult<never>> {
	await cancelBody(source.body);
	return { ok: false, tooLarge };
}

/** Read a request body without allowing a missing or forged Content-Length to bypass the limit. */
export async function readTextBody(source: BodySource, maxBytes: number): Promise<BodyReadResult<string>> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new RangeError('maxBytes must be a non-negative safe integer');
	}
	const contentLength = source.headers.get('Content-Length');
	if (contentLength !== null) {
		if (!/^\d+$/.test(contentLength)) return rejectBody(source, false);
		const length = Number(contentLength);
		if (!Number.isSafeInteger(length)) return rejectBody(source, true);
		if (length > maxBytes) return rejectBody(source, true);
	}
	if (!source.body) return { ok: true, value: '' };

	const reader = source.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let bytes = 0;
	const chunks: string[] = [];
	const rejectInvalidEncoding = async (): Promise<BodyReadResult<never>> => {
		try {
			await reader.cancel();
		} catch {
			// Invalid UTF-8 remains a client error even if cancellation itself fails.
		}
		return { ok: false, tooLarge: false };
	};
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) {
				let tail: string;
				try {
					tail = decoder.decode();
				} catch {
					return rejectInvalidEncoding();
				}
				if (tail) chunks.push(tail);
				return { ok: true, value: chunks.join('') };
			}
			if (chunk.value) {
				bytes += chunk.value.byteLength;
				if (bytes > maxBytes) {
					try {
						await reader.cancel();
					} catch {
						// The size classification is still valid if the upstream cancel hook fails.
					}
					return { ok: false, tooLarge: true };
				}
				let decoded: string;
				try {
					decoded = decoder.decode(chunk.value, { stream: true });
				} catch {
					return rejectInvalidEncoding();
				}
				if (decoded) chunks.push(decoded);
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export async function readJsonBody(source: BodySource, maxBytes: number): Promise<BodyReadResult<unknown>> {
	const body = await readTextBody(source, maxBytes);
	if (!body.ok) return body;
	try {
		return { ok: true, value: JSON.parse(body.value) as unknown };
	} catch {
		return { ok: false, tooLarge: false };
	}
}

export interface FileEntry {
	name: string;
	path: string;
	type: 'file' | 'directory';
	size: number;
	contentType?: string;
	modifiedAt: string;
	etag: string;
}

export interface FileListing {
	path: string;
	entries: FileEntry[];
}

export interface CalendarSummary {
	id: string;
	displayName: string;
	color: string;
	ctag: string;
}

export interface CalendarEvent {
	uid: string;
	/** Stable CalDAV object filename; unlike UID this value is safe to use as a storage path segment. */
	resourceName?: string;
	title: string;
	start: string;
	end: string;
	allDay: boolean;
	description?: string;
	location?: string;
	calendarId: string;
	etag?: string;
	kind?: 'event' | 'birthday';
	calendarSystem?: 'solar' | 'lunar';
	recurrence?: 'yearly';
	seriesStart?: string;
	lunarDate?: {
		year: number;
		month: number;
		day: number;
		leap: boolean;
	};
}

export interface DeviceSession {
	id: string;
	name: string;
	browser: string;
	platform: string;
	type: 'desktop' | 'mobile' | 'tablet' | 'unknown';
	ip?: string;
	createdAt: string;
	lastSeenAt: string;
	expiresAt: string;
	current: boolean;
}

export interface Note {
	id: string;
	title: string;
	content: string;
	pinned: boolean;
	archived: boolean;
	createdAt: string;
	updatedAt: string;
	accessedAt: string;
	folderId?: string | null;
}

export interface NotePage {
	items: Note[];
	page: number;
	pageSize: number;
	total: number;
	hasMore: boolean;
}

// A search excerpt is not a hydrated note and must never be used for editing.
export interface NoteSearchResult extends Pick<Note, 'id' | 'title' | 'folderId' | 'archived' | 'pinned'> {
	excerpt: string;
}
export interface NoteSearchPage extends Omit<NotePage, 'items'> {
	items: NoteSearchResult[];
}
export const NOTE_SEARCH_PAGE_SIZE = 40;
export const NOTE_SEARCH_QUERY_LIMIT = 200;
export const NOTE_SEARCH_EXCERPT_SIZE = 240;
export const NOTE_SEARCH_CONTEXT = 14;

export interface NoteFolder {
	id: string;
	name: string;
	parentId: string | null;
	noteCount: number;
	createdAt: string;
	updatedAt: string;
}

export interface BookmarkNode {
	id: string;
	title: string;
	dateModified: number;
	url?: string;
	children?: BookmarkNode[];
}

export interface BookmarkHub {
	version: string;
	uniqueId: string;
	clientInfo?: {
		lastSyncedBy?: string;
		syncedAt?: number;
	};
	sha?: string;
	nodes: BookmarkNode[];
}

export function normalizeBookmarkHub(value: unknown): BookmarkHub | null {
	if (!isRecord(value) || typeof value.version !== 'string' || !Array.isArray(value.nodes)) return null;
	let nodeCount = 0;
	const normalizeNodes = (nodes: unknown[], depth: number): BookmarkNode[] | null => {
		if (depth > 20) return null;
		const normalized: BookmarkNode[] = [];
		for (const candidate of nodes) {
			nodeCount += 1;
			if (
				nodeCount > 5_000 ||
				!isRecord(candidate) ||
				typeof candidate.id !== 'string' ||
				typeof candidate.title !== 'string' ||
				typeof candidate.dateModified !== 'number' ||
				!Number.isFinite(candidate.dateModified) ||
				(candidate.url !== undefined && typeof candidate.url !== 'string') ||
				(candidate.children !== undefined && !Array.isArray(candidate.children))
			)
				return null;
			const children = candidate.children ? normalizeNodes(candidate.children, depth + 1) : undefined;
			if (candidate.children && !children) return null;
			normalized.push({
				id: candidate.id.slice(0, 500),
				title: candidate.title.slice(0, 2_000),
				dateModified: candidate.dateModified,
				...(typeof candidate.url === 'string' ? { url: candidate.url.slice(0, 8_192) } : {}),
				...(children ? { children } : {}),
			});
		}
		return normalized;
	};
	const nodes = normalizeNodes(value.nodes, 0);
	if (!nodes) return null;
	const clientInfo = isRecord(value.clientInfo)
		? {
				...(typeof value.clientInfo.lastSyncedBy === 'string'
					? { lastSyncedBy: value.clientInfo.lastSyncedBy.slice(0, 200) }
					: {}),
				...(typeof value.clientInfo.syncedAt === 'number' && Number.isFinite(value.clientInfo.syncedAt)
					? { syncedAt: value.clientInfo.syncedAt }
					: {}),
			}
		: undefined;
	return {
		version: value.version.slice(0, 100),
		uniqueId: typeof value.uniqueId === 'string' ? value.uniqueId.slice(0, 200) : '',
		...(clientInfo && Object.keys(clientInfo).length ? { clientInfo } : {}),
		...(typeof value.sha === 'string' ? { sha: value.sha.slice(0, 200) } : {}),
		nodes,
	};
}
