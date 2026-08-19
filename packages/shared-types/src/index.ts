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

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Run async work with a fixed concurrency ceiling while preserving input order. */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const run = async () => {
		while (nextIndex < items.length) {
			const index = nextIndex;
			nextIndex += 1;
			results[index] = await worker(items[index], index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, Math.floor(concurrency))) }, run));
	return results;
}

export type BodyReadResult<T> = { ok: true; value: T } | { ok: false; tooLarge: boolean };

type BodySource = Pick<Request, 'body' | 'headers'>;

/** Read a request body without allowing a missing or forged Content-Length to bypass the limit. */
export async function readTextBody(source: BodySource, maxBytes: number): Promise<BodyReadResult<string>> {
	const contentLength = source.headers.get('Content-Length');
	if (contentLength !== null) {
		const length = Number(contentLength);
		if (!Number.isFinite(length) || length < 0) return { ok: false, tooLarge: false };
		if (length > maxBytes) return { ok: false, tooLarge: true };
	}
	if (!source.body) return { ok: true, value: '' };

	const reader = source.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let value = '';
	while (true) {
		const chunk = await reader.read();
		if (chunk.value) {
			bytes += chunk.value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel();
				return { ok: false, tooLarge: true };
			}
			value += decoder.decode(chunk.value, { stream: !chunk.done });
		}
		if (chunk.done) {
			value += decoder.decode();
			return { ok: true, value };
		}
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
