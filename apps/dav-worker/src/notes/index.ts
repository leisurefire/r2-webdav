import {
	cancelBody,
	isRecord,
	isUuid,
	readJsonBody,
	type ApiErrorCode,
	type ApiResponse,
	type Note,
	type NoteFolder,
	type NotePage,
	type NoteSearchPage,
	NOTE_SEARCH_PAGE_SIZE,
	NOTE_SEARCH_QUERY_LIMIT,
	NOTE_SEARCH_CONTEXT,
	NOTE_SEARCH_EXCERPT_SIZE,
} from '@r2-webdav/shared-types';

interface Env {
	NOTES_DB: D1Database;
}

interface NoteRow {
	id: string;
	title: string;
	content: string;
	is_pinned: number;
	is_archived: number;
	created_at: string;
	updated_at: string;
	accessed_at: string;
	folder_id: string | null;
}

interface FolderRow {
	id: string;
	name: string;
	parent_id: string | null;
	note_count: number;
	created_at: string;
	updated_at: string;
}

const MAX_NOTE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_METADATA_BODY_BYTES = 32 * 1024;
const MAX_CONTENT_PAGE_SIZE = 4;
const MAX_NOTE_OFFSET = 100_000;
const MAX_NOTE_FOLDERS = 5_000;
const MAX_NOTE_FOLDER_DEPTH = 100;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

function json<T>(payload: ApiResponse<T>, status = 200): Response {
	return Response.json(payload, {
		status,
		headers: {
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Referrer-Policy': 'no-referrer',
			'X-Frame-Options': 'DENY',
		},
	});
}

function error(code: ApiErrorCode, message: string, status: number): Response {
	return json({ ok: false, error: { code, message } }, status);
}

function data<T>(value: T, status = 200): Response {
	return json({ ok: true, data: value }, status);
}

function methodNotAllowed(methods: readonly string[]): Response {
	const response = error('METHOD_NOT_ALLOWED', 'Method not allowed for this endpoint', 405);
	response.headers.set('Allow', methods.join(', '));
	return response;
}

function isStorageConflict(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		/\b(?:(?:UNIQUE|FOREIGN KEY) constraint failed|invalid folder parent|folder cycle|folder depth limit)\b/i.test(
			cause.message,
		)
	);
}

async function readObjectBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
		await cancelBody(request.body);
		return error('BAD_REQUEST', 'Content-Type must be application/json', 415);
	}
	const result = await readJsonBody(request, maxBytes);
	if (!result.ok) {
		return result.tooLarge
			? error('PAYLOAD_TOO_LARGE', 'Request body is too large', 413)
			: error('BAD_REQUEST', 'Request body must be valid JSON', 400);
	}
	return isRecord(result.value) ? result.value : error('BAD_REQUEST', 'Request body must be a JSON object', 400);
}

function expectedDeleteVersion(request: Request, resource = 'note'): string | Response {
	const header = request.headers.get('If-Match')?.trim();
	const headerValue = header?.startsWith('"') && header.endsWith('"') ? header.slice(1, -1) : header;
	const queryValue = new URL(request.url).searchParams.get('expectedUpdatedAt');
	if (headerValue && queryValue && headerValue !== queryValue) {
		return error('BAD_REQUEST', `Conflicting expected ${resource} versions`, 400);
	}
	const value = headerValue || queryValue;
	if (!value) return error('CONFLICT', `A ${resource} version is required for deletion`, 409);
	const timestamp = Date.parse(value);
	if (value.length > 64 || CONTROL_CHARACTERS.test(value) || !Number.isFinite(timestamp)) {
		return error('BAD_REQUEST', `Invalid expected ${resource} version`, 400);
	}
	return value;
}

function note(row: NoteRow): Note {
	return {
		id: row.id,
		title: row.title,
		content: row.content,
		pinned: Boolean(row.is_pinned),
		archived: Boolean(row.is_archived),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		accessedAt: row.accessed_at,
		folderId: row.folder_id,
	};
}

function folder(row: FolderRow): NoteFolder {
	return {
		id: row.id,
		name: row.name,
		parentId: row.parent_id,
		noteCount: Number(row.note_count),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

async function folderExists(env: Env, owner: string, id: string): Promise<boolean> {
	return Boolean(
		await env.NOTES_DB.prepare('SELECT id FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?')
			.bind(id, owner)
			.first(),
	);
}

async function validFolderParent(env: Env, owner: string, folderId: string, parentId: string | null): Promise<boolean> {
	const result = await env.NOTES_DB.prepare(
		`WITH RECURSIVE
		 ancestors(id, parent_id, depth) AS (
			SELECT id, parent_id, 1 FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?
			UNION ALL
			SELECT folder.id, folder.parent_id, ancestors.depth + 1
			FROM r2_webdav_note_folders folder
			JOIN ancestors ON folder.id = ancestors.parent_id
			WHERE folder.user_id = ? AND ancestors.depth <= ?
		 ),
		 descendants(id, depth) AS (
			SELECT id, 1 FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?
			UNION ALL
			SELECT folder.id, descendants.depth + 1
			FROM r2_webdav_note_folders folder
			JOIN descendants ON folder.parent_id = descendants.id
			WHERE folder.user_id = ? AND descendants.depth <= ?
		 )
		SELECT (SELECT COUNT(*) FROM ancestors) AS count,
		       (SELECT MAX(CASE WHEN id = ? THEN 1 ELSE 0 END) FROM ancestors) AS creates_cycle,
		       COALESCE((SELECT MAX(depth) FROM ancestors), 0) AS max_depth,
		       COALESCE((SELECT MAX(depth) FROM descendants), 1) AS subtree_depth`,
	)
		.bind(parentId, owner, owner, MAX_NOTE_FOLDER_DEPTH, folderId, owner, owner, MAX_NOTE_FOLDER_DEPTH, folderId)
		.first<{ count: number; creates_cycle: number | null; max_depth: number; subtree_depth: number }>();
	const ancestorDepth = Number(result?.max_depth ?? 0);
	const subtreeDepth = Number(result?.subtree_depth ?? 1);
	return (
		(parentId === null || Boolean(result?.count)) &&
		!result?.creates_cycle &&
		ancestorDepth <= MAX_NOTE_FOLDER_DEPTH &&
		subtreeDepth <= MAX_NOTE_FOLDER_DEPTH &&
		ancestorDepth + subtreeDepth <= MAX_NOTE_FOLDER_DEPTH
	);
}

async function siblingFolderExists(
	env: Env,
	owner: string,
	name: string,
	parentId: string | null,
	excludingId?: string,
): Promise<boolean> {
	let query = 'SELECT id FROM r2_webdav_note_folders WHERE user_id = ? AND parent_id IS ? AND name = ? COLLATE NOCASE';
	const values: unknown[] = [owner, parentId, name];
	if (excludingId) {
		query += ' AND id != ?';
		values.push(excludingId);
	}
	return Boolean(
		await env.NOTES_DB.prepare(query)
			.bind(...values)
			.first(),
	);
}

async function listNotes(request: Request, env: Env, owner: string): Promise<Response> {
	const url = new URL(request.url);
	const pageParam = url.searchParams.get('page') ?? '1';
	const limitParam = url.searchParams.get('limit') ?? '20';
	if (!/^\d{1,7}$/.test(pageParam) || !/^\d{1,3}$/.test(limitParam)) {
		return error('BAD_REQUEST', 'Invalid pagination parameters', 400);
	}
	const page = Math.max(1, Math.min(1_000_000, Number.parseInt(pageParam, 10)));
	let pageSize = Math.min(50, Math.max(1, Number.parseInt(limitParam, 10)));
	const archived = url.searchParams.get('archived') === '1' ? 1 : 0;
	// content=0|false|meta returns index rows without bodies for tree loading.
	const contentParam = (url.searchParams.get('content') ?? '1').toLowerCase();
	const includeContent = !(contentParam === '0' || contentParam === 'false' || contentParam === 'meta');
	if (includeContent) pageSize = Math.min(pageSize, MAX_CONTENT_PAGE_SIZE);
	const folderFilter = url.searchParams.get('folder');
	if (folderFilter && folderFilter !== 'root' && !isUuid(folderFilter)) {
		return error('BAD_REQUEST', 'Invalid folder ID', 400);
	}
	const titleFilter = url.searchParams.get('title');
	if (
		titleFilter !== null &&
		(!titleFilter.trim() || titleFilter.length > 200 || CONTROL_CHARACTERS.test(titleFilter))
	) {
		return error('BAD_REQUEST', 'Invalid note title filter', 400);
	}
	const offset = (page - 1) * pageSize;
	if (offset > MAX_NOTE_OFFSET) return error('BAD_REQUEST', 'Requested page is too far from the start', 400);
	let where = 'user_id = ? AND is_archived = ?';
	const bindings: unknown[] = [owner, archived];
	if (folderFilter === 'root') where += ' AND folder_id IS NULL';
	else if (folderFilter) {
		where += ' AND folder_id = ?';
		bindings.push(folderFilter);
	}
	if (titleFilter !== null) {
		where += ' AND title = ? COLLATE NOCASE';
		bindings.push(titleFilter.trim());
	}
	const select = includeContent
		? 'id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id'
		: "id, title, '' AS content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id";
	const count = await env.NOTES_DB.prepare(`SELECT COUNT(*) AS total FROM r2_webdav_notes WHERE ${where}`)
		.bind(...bindings)
		.first<{ total: number }>();
	const total = Number(count?.total ?? 0);
	if (offset >= total && offset > 0) {
		return data({ items: [], page, pageSize, total, hasMore: false } satisfies NotePage);
	}
	const rows = await env.NOTES_DB.prepare(
		`SELECT ${select}
			 FROM r2_webdav_notes WHERE ${where}
			 ORDER BY is_pinned DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?`,
	)
		.bind(...bindings, pageSize, offset)
		.all<NoteRow>();
	return data({
		items: rows.results.map(note),
		page,
		pageSize,
		total,
		hasMore: offset + rows.results.length < total,
	} satisfies NotePage);
}

async function searchNotes(request: Request, env: Env, owner: string): Promise<Response> {
	const body = await readObjectBody(request, MAX_METADATA_BODY_BYTES);
	if (body instanceof Response) return body;
	const query = typeof body.query === 'string' ? body.query.trim() : '';
	const page = body.page ?? 1;
	if (!query || query.length > NOTE_SEARCH_QUERY_LIMIT || CONTROL_CHARACTERS.test(query))
		return error('BAD_REQUEST', 'Invalid search query', 400);
	if (
		typeof page !== 'number' ||
		!Number.isSafeInteger(page) ||
		page < 1 ||
		(page - 1) * NOTE_SEARCH_PAGE_SIZE > MAX_NOTE_OFFSET
	)
		return error('BAD_REQUEST', 'Invalid search page', 400);
	const offset = (page - 1) * NOTE_SEARCH_PAGE_SIZE;
	// Keep the ranked set small: count and page IDs, then extract only those snippets.
	// instr treats %, _ and punctuation literally, including in Markdown and URLs.
	const match = 'user_id = ?1 AND (instr(lower(title), lower(?2)) > 0 OR instr(lower(content), lower(?2)) > 0)';
	const rows = await env.NOTES_DB.prepare(
		`WITH hits AS (
			SELECT id, COUNT(*) OVER () AS total
			FROM r2_webdav_notes WHERE ${match}
			ORDER BY is_archived, is_pinned DESC, updated_at DESC, id DESC LIMIT ?3 OFFSET ?4
		)
		SELECT n.id, n.title, n.folder_id, n.is_archived, n.is_pinned, hits.total,
			substr(n.content, MAX(1, instr(lower(n.content), lower(?2)) - ?5), ?6) AS excerpt
		FROM hits JOIN r2_webdav_notes n ON n.id=hits.id AND n.user_id=?1
		ORDER BY n.is_archived, n.is_pinned DESC, n.updated_at DESC, n.id DESC`,
	)
		.bind(owner, query, NOTE_SEARCH_PAGE_SIZE, offset, NOTE_SEARCH_CONTEXT, NOTE_SEARCH_EXCERPT_SIZE)
		.all<
			Pick<NoteRow, 'id' | 'title' | 'folder_id' | 'is_archived' | 'is_pinned'> & { total: number; excerpt: string }
		>();
	let total = rows.results[0]?.total ?? 0;
	if (!total && offset) {
		// A concurrent deletion may remove the last page.
		total =
			(
				await env.NOTES_DB.prepare(`SELECT COUNT(*) AS total FROM r2_webdav_notes WHERE ${match}`)
					.bind(owner, query)
					.first<{ total: number }>()
			)?.total ?? 0;
	}
	const items = rows.results.map((row) => ({
		id: row.id,
		title: row.title,
		folderId: row.folder_id,
		archived: !!row.is_archived,
		pinned: !!row.is_pinned,
		excerpt: row.excerpt,
	}));
	return data({
		items,
		page,
		pageSize: NOTE_SEARCH_PAGE_SIZE,
		total,
		hasMore: offset + items.length < total,
	} satisfies NoteSearchPage);
}

async function getNote(env: Env, owner: string, id: string): Promise<Response> {
	const row = await env.NOTES_DB.prepare(
		'SELECT id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id FROM r2_webdav_notes WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<NoteRow>();
	if (!row) return error('NOT_FOUND', 'Note not found', 404);
	return data(note(row));
}

async function createNote(request: Request, env: Env, owner: string): Promise<Response> {
	const input = await readObjectBody(request, MAX_NOTE_BODY_BYTES);
	if (input instanceof Response) return input;
	if (input.title !== undefined && typeof input.title !== 'string')
		return error('BAD_REQUEST', 'Invalid note title', 400);
	if (input.content !== undefined && typeof input.content !== 'string')
		return error('BAD_REQUEST', 'Invalid note content', 400);
	if (input.folderId !== undefined && input.folderId !== null && typeof input.folderId !== 'string')
		return error('BAD_REQUEST', 'Invalid folder ID', 400);
	if (input.id !== undefined && !isUuid(input.id)) return error('BAD_REQUEST', 'Invalid note ID', 400);
	const title = input.title?.trim() || 'Untitled note';
	if (title.length > 200 || CONTROL_CHARACTERS.test(title)) {
		return error('BAD_REQUEST', 'Note title is invalid', 400);
	}
	const folderId = input.folderId ?? null;
	if (folderId !== null && (!isUuid(folderId) || !(await folderExists(env, owner, folderId)))) {
		return error('BAD_REQUEST', 'Folder not found', 400);
	}
	// Prefer a client-generated UUID so the UI can open the note before the network returns.
	const id = input.id ? input.id.toLowerCase() : crypto.randomUUID();
	const now = new Date().toISOString();
	try {
		await env.NOTES_DB.prepare(
			`INSERT INTO r2_webdav_notes
			 (id, user_id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id)
			 VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
		)
			.bind(id, owner, title, input.content ?? '', now, now, now, folderId)
			.run();
	} catch (cause) {
		if (!isStorageConflict(cause)) throw cause;
		return error('CONFLICT', 'Note ID or folder conflicts with a concurrent change', 409);
	}
	return data(
		{
			id,
			title,
			content: input.content ?? '',
			pinned: false,
			archived: false,
			createdAt: now,
			updatedAt: now,
			accessedAt: now,
			folderId,
		} satisfies Note,
		201,
	);
}

async function updateNote(request: Request, env: Env, owner: string, id: string): Promise<Response> {
	const input = await readObjectBody(request, MAX_NOTE_BODY_BYTES);
	if (input instanceof Response) return input;
	if (input.title !== undefined && typeof input.title !== 'string')
		return error('BAD_REQUEST', 'Invalid note title', 400);
	if (input.content !== undefined && typeof input.content !== 'string')
		return error('BAD_REQUEST', 'Invalid note content', 400);
	if (input.pinned !== undefined && typeof input.pinned !== 'boolean')
		return error('BAD_REQUEST', 'Invalid pinned value', 400);
	if (input.archived !== undefined && typeof input.archived !== 'boolean')
		return error('BAD_REQUEST', 'Invalid archived value', 400);
	if (input.folderId !== undefined && input.folderId !== null && typeof input.folderId !== 'string')
		return error('BAD_REQUEST', 'Invalid folder ID', 400);
	if (input.expectedUpdatedAt !== undefined && typeof input.expectedUpdatedAt !== 'string') {
		return error('BAD_REQUEST', 'Invalid expected note version', 400);
	}
	if (input.expectedUpdatedAt === undefined) {
		return error('CONFLICT', 'expectedUpdatedAt is required for note changes', 409);
	}
	const expectedUpdatedAt = input.expectedUpdatedAt as string;
	const expectedTime = Date.parse(expectedUpdatedAt);
	if (
		expectedUpdatedAt.length > 64 ||
		expectedUpdatedAt.length === 0 ||
		!Number.isFinite(expectedTime) ||
		expectedTime >= 8.64e15
	) {
		return error('BAD_REQUEST', 'Invalid expected note version', 400);
	}
	if (
		input.title !== undefined &&
		(!input.title.trim() || input.title.trim().length > 200 || CONTROL_CHARACTERS.test(input.title))
	) {
		return error('BAD_REQUEST', 'A title between 1 and 200 characters is required', 400);
	}
	const updates: string[] = [];
	const values: unknown[] = [];
	if (input.title !== undefined) {
		updates.push('title = ?');
		values.push(input.title.trim());
	}
	if (input.content !== undefined) {
		updates.push('content = ?');
		values.push(input.content);
	}
	if (input.pinned !== undefined) {
		updates.push('is_pinned = ?');
		values.push(input.pinned ? 1 : 0);
	}
	if (input.archived !== undefined) {
		updates.push('is_archived = ?');
		values.push(input.archived ? 1 : 0);
	}
	if (input.folderId !== undefined) {
		if (input.folderId !== null && (!isUuid(input.folderId) || !(await folderExists(env, owner, input.folderId)))) {
			return error('BAD_REQUEST', 'Folder not found', 400);
		}
		updates.push('folder_id = ?');
		values.push(input.folderId);
	}
	if (!updates.length) return error('BAD_REQUEST', 'No note changes supplied', 400);
	// The version must advance even when two mutations reach D1 in the same
	// millisecond. This also prevents a stale value from becoming valid again.
	const now = new Date(Math.max(Date.now(), expectedTime + 1)).toISOString();
	updates.push('updated_at = ?');
	values.push(now);
	// Only content edits count as an "access"; pin/archive/move must not pollute recency.
	if (input.title !== undefined || input.content !== undefined) {
		updates.push('accessed_at = ?');
		values.push(now);
	}
	values.push(id, owner);
	values.push(expectedUpdatedAt);
	const committed = await env.NOTES_DB.prepare(
		`UPDATE r2_webdav_notes SET ${updates.join(', ')}
		 WHERE id = ? AND user_id = ? AND updated_at = ?
		 RETURNING id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id`,
	)
		.bind(...values)
		.first<NoteRow>();
	if (!committed) {
		const exists = await env.NOTES_DB.prepare('SELECT updated_at FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
			.bind(id, owner)
			.first<{ updated_at: string }>();
		return exists
			? error('CONFLICT', 'Note changed concurrently; reload before saving', 409)
			: error('NOT_FOUND', 'Note not found', 404);
	}
	return data(note(committed));
}

async function listFolders(env: Env, owner: string): Promise<Response> {
	const rows = await env.NOTES_DB.prepare(
		`SELECT f.id, f.name, f.parent_id, f.created_at, f.updated_at, COUNT(n.id) AS note_count
		 FROM r2_webdav_note_folders f
		 LEFT JOIN r2_webdav_notes n ON n.folder_id = f.id AND n.user_id = f.user_id AND n.is_archived = 0
		 WHERE f.user_id = ?
		 GROUP BY f.id, f.name, f.parent_id, f.created_at, f.updated_at
		 ORDER BY f.name COLLATE NOCASE, f.id LIMIT ?`,
	)
		.bind(owner, MAX_NOTE_FOLDERS + 1)
		.all<FolderRow>();
	if (rows.results.length > MAX_NOTE_FOLDERS) return error('PAYLOAD_TOO_LARGE', 'Too many note folders to list', 413);
	return data(rows.results.map(folder));
}

async function createFolder(request: Request, env: Env, owner: string): Promise<Response> {
	const input = await readObjectBody(request, MAX_METADATA_BODY_BYTES);
	if (input instanceof Response) return input;
	if (typeof input.name !== 'string') return error('BAD_REQUEST', 'Invalid folder name', 400);
	if (input.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string')
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	if (CONTROL_CHARACTERS.test(input.name)) return error('BAD_REQUEST', 'Invalid folder name', 400);
	const name = input.name.replace(/\s+/g, ' ').trim();
	const parentId = input.parentId ?? null;
	if (!name || name.length > 100)
		return error('BAD_REQUEST', 'A folder name between 1 and 100 characters is required', 400);
	if (parentId !== null && !isUuid(parentId)) return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	const id = crypto.randomUUID();
	if (!(await validFolderParent(env, owner, id, parentId))) return error('BAD_REQUEST', 'Parent folder not found', 400);
	if (await siblingFolderExists(env, owner, name, parentId)) {
		return error('CONFLICT', 'A folder with this name already exists here', 409);
	}
	const now = new Date().toISOString();
	try {
		await env.NOTES_DB.prepare(
			'INSERT INTO r2_webdav_note_folders (id, user_id, name, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
		)
			.bind(id, owner, name, parentId, now, now)
			.run();
	} catch (cause) {
		if (!isStorageConflict(cause)) throw cause;
		return error('CONFLICT', 'A folder with this name already exists', 409);
	}
	return data({ id, name, parentId, noteCount: 0, createdAt: now, updatedAt: now } satisfies NoteFolder, 201);
}

async function renameFolder(request: Request, env: Env, owner: string, id: string): Promise<Response> {
	const input = await readObjectBody(request, MAX_METADATA_BODY_BYTES);
	if (input instanceof Response) return input;
	if (input.name === undefined && input.parentId === undefined) {
		return error('BAD_REQUEST', 'No folder changes supplied', 400);
	}
	if (input.name !== undefined && typeof input.name !== 'string')
		return error('BAD_REQUEST', 'Invalid folder name', 400);
	if (typeof input.name === 'string' && CONTROL_CHARACTERS.test(input.name)) {
		return error('BAD_REQUEST', 'Invalid folder name', 400);
	}
	if (input.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string')
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	if (input.parentId !== undefined && input.parentId !== null && !isUuid(input.parentId)) {
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	}
	if (typeof input.expectedUpdatedAt !== 'string') {
		return error('CONFLICT', 'expectedUpdatedAt is required for folder changes', 409);
	}
	const expectedUpdatedAt = input.expectedUpdatedAt;
	const expectedTime = Date.parse(expectedUpdatedAt);
	if (
		expectedUpdatedAt.length > 64 ||
		expectedUpdatedAt.length === 0 ||
		!Number.isFinite(expectedTime) ||
		expectedTime >= 8.64e15
	) {
		return error('BAD_REQUEST', 'Invalid expected folder version', 400);
	}
	const current = await env.NOTES_DB.prepare(
		'SELECT id, name, parent_id, updated_at FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<Pick<FolderRow, 'id' | 'name' | 'parent_id' | 'updated_at'>>();
	if (!current) return error('NOT_FOUND', 'Folder not found', 404);
	if (current.updated_at !== expectedUpdatedAt) {
		return error('CONFLICT', 'Folder changed concurrently; reload before saving', 409);
	}
	const name = input.name === undefined ? current.name : input.name.replace(/\s+/g, ' ').trim();
	const parentId = input.parentId === undefined ? current.parent_id : input.parentId;
	if (!name || name.length > 100)
		return error('BAD_REQUEST', 'A folder name between 1 and 100 characters is required', 400);
	if (!(await validFolderParent(env, owner, id, parentId))) {
		return error('BAD_REQUEST', 'A folder cannot be moved into itself or one of its descendants', 400);
	}
	if (await siblingFolderExists(env, owner, name, parentId, id)) {
		return error('CONFLICT', 'A folder with this name already exists here', 409);
	}
	const now = new Date(Math.max(Date.now(), expectedTime + 1)).toISOString();
	let committed: Omit<FolderRow, 'note_count'> | null;
	try {
		committed = await env.NOTES_DB.prepare(
			`UPDATE r2_webdav_note_folders SET name = ?, parent_id = ?, updated_at = ?
			 WHERE id = ? AND user_id = ? AND updated_at = ?
			 RETURNING id, name, parent_id, created_at, updated_at`,
		)
			.bind(name, parentId, now, id, owner, expectedUpdatedAt)
			.first<Omit<FolderRow, 'note_count'>>();
	} catch (cause) {
		if (!isStorageConflict(cause)) throw cause;
		return error('CONFLICT', 'Folder name or hierarchy conflicts with a concurrent change', 409);
	}
	if (!committed) {
		const exists = await folderExists(env, owner, id);
		return exists
			? error('CONFLICT', 'Folder changed concurrently; reload before saving', 409)
			: error('NOT_FOUND', 'Folder not found', 404);
	}
	const count = await env.NOTES_DB.prepare(
		'SELECT COUNT(*) AS note_count FROM r2_webdav_notes WHERE folder_id = ? AND user_id = ? AND is_archived = 0',
	)
		.bind(id, owner)
		.first<{ note_count: number }>();
	return data(folder({ ...committed, note_count: Number(count?.note_count ?? 0) }));
}

async function deleteFolder(request: Request, env: Env, owner: string, id: string): Promise<Response> {
	const expectedUpdatedAt = expectedDeleteVersion(request, 'folder');
	if (expectedUpdatedAt instanceof Response) return expectedUpdatedAt;
	const existing = await env.NOTES_DB.prepare(
		'SELECT parent_id, updated_at FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<{ parent_id: string | null; updated_at: string }>();
	if (!existing) return error('NOT_FOUND', 'Folder not found', 404);
	if (existing.updated_at !== expectedUpdatedAt) {
		return error('CONFLICT', 'Folder changed concurrently; reload before deleting', 409);
	}
	const now = new Date(Math.max(Date.now(), Date.parse(expectedUpdatedAt) + 1)).toISOString();
	const conflictingChild = await env.NOTES_DB.prepare(
		`SELECT child.id FROM r2_webdav_note_folders child
		 JOIN r2_webdav_note_folders sibling
		   ON sibling.user_id = child.user_id
		   AND sibling.parent_id IS ?
		   AND sibling.name = child.name COLLATE NOCASE
		   AND sibling.id != child.id
		 WHERE child.user_id = ? AND child.parent_id = ? LIMIT 1`,
	)
		.bind(existing.parent_id, owner, id)
		.first();
	if (conflictingChild) {
		return error('CONFLICT', 'Move or rename conflicting subfolders before deleting this folder', 409);
	}
	// Reparent notes/subfolders one level up, then drop the folder. Touch updated_at so
	// recently dissolved notes can still surface in recency-ordered indexes.
	let results: D1Result<unknown>[];
	try {
		results = await env.NOTES_DB.batch([
			env.NOTES_DB.prepare(
				`UPDATE r2_webdav_notes
				 SET folder_id = ?,
				     updated_at = CASE WHEN updated_at >= ?
				       THEN strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds') ELSE ? END
				 WHERE folder_id = ? AND user_id = ?
				   AND EXISTS (SELECT 1 FROM r2_webdav_note_folders target
				               WHERE target.id = ? AND target.user_id = ? AND target.updated_at = ?)`,
			).bind(existing.parent_id, now, now, id, owner, id, owner, expectedUpdatedAt),
			env.NOTES_DB.prepare(
				`UPDATE r2_webdav_note_folders
				 SET parent_id = ?,
				     updated_at = CASE WHEN updated_at >= ?
				       THEN strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds') ELSE ? END
				 WHERE parent_id = ? AND user_id = ?
				   AND EXISTS (SELECT 1 FROM r2_webdav_note_folders target
				               WHERE target.id = ? AND target.user_id = ? AND target.updated_at = ?)`,
			).bind(existing.parent_id, now, now, id, owner, id, owner, expectedUpdatedAt),
			env.NOTES_DB.prepare('DELETE FROM r2_webdav_note_folders WHERE id = ? AND user_id = ? AND updated_at = ?').bind(
				id,
				owner,
				expectedUpdatedAt,
			),
		]);
	} catch (cause) {
		if (!isStorageConflict(cause)) throw cause;
		return error('CONFLICT', 'Folder hierarchy conflicts with a concurrent change', 409);
	}
	if (!(results[2]?.meta.changes ?? 0)) {
		const exists = await folderExists(env, owner, id);
		return exists
			? error('CONFLICT', 'Folder changed concurrently; reload before deleting', 409)
			: error('NOT_FOUND', 'Folder not found', 404);
	}
	return data({ deleted: true });
}

async function deleteNote(request: Request, env: Env, owner: string, id: string): Promise<Response> {
	const expectedUpdatedAt = expectedDeleteVersion(request);
	if (expectedUpdatedAt instanceof Response) return expectedUpdatedAt;
	const result = await env.NOTES_DB.prepare(
		'DELETE FROM r2_webdav_notes WHERE id = ? AND user_id = ? AND updated_at = ?',
	)
		.bind(id, owner, expectedUpdatedAt)
		.run();
	if (!(result.meta.changes ?? 0)) {
		const exists = await env.NOTES_DB.prepare('SELECT id FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
			.bind(id, owner)
			.first();
		return exists
			? error('CONFLICT', 'Note changed concurrently; reload before deleting', 409)
			: error('NOT_FOUND', 'Note not found', 404);
	}
	return data({ deleted: true });
}

/** Internal service: callers must authenticate and authorize the owner before dispatch. */
export async function handleNotes(request: Request, env: Env, owner: string, rawId: string[]): Promise<Response> {
	try {
		if (rawId[0] === 'folders') {
			if (rawId.length > 2) return error('NOT_FOUND', 'Folder endpoint not found', 404);
			const folderId = rawId[1];
			if (folderId && !isUuid(folderId)) return error('BAD_REQUEST', 'Invalid folder ID', 400);
			if (!folderId && request.method === 'GET') return await listFolders(env, owner);
			if (!folderId && request.method === 'POST') return await createFolder(request, env, owner);
			if (folderId && request.method === 'PATCH') return await renameFolder(request, env, owner, folderId);
			if (folderId && request.method === 'DELETE') return await deleteFolder(request, env, owner, folderId);
			return methodNotAllowed(folderId ? ['PATCH', 'DELETE'] : ['GET', 'POST']);
		}
		if (rawId.length > 1) return error('NOT_FOUND', 'Notes endpoint not found', 404);
		const id = rawId[0] || null;
		if (id === 'search')
			return request.method === 'POST' ? await searchNotes(request, env, owner) : methodNotAllowed(['POST']);
		if (id && !isUuid(id)) return error('BAD_REQUEST', 'Invalid note ID', 400);
		if (!id && request.method === 'GET') return await listNotes(request, env, owner);
		if (!id && request.method === 'POST') return await createNote(request, env, owner);
		if (id && request.method === 'GET') return await getNote(env, owner, id);
		if (id && request.method === 'PATCH') return await updateNote(request, env, owner, id);
		if (id && request.method === 'DELETE') return await deleteNote(request, env, owner, id);
		return methodNotAllowed(id ? ['GET', 'PATCH', 'DELETE'] : ['GET', 'POST']);
	} catch (cause) {
		console.error('Notes service failed', cause);
		return error('INTERNAL_ERROR', 'Notes database is unavailable', 500);
	} finally {
		await cancelBody(request.body);
	}
}
