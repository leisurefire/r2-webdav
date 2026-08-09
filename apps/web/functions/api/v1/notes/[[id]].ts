import {
	isRecord,
	isSessionToken,
	isUuid,
	readJsonBody,
	type ApiErrorCode,
	type ApiResponse,
	type Note,
	type NoteFolder,
	type NotePage,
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

const encoder = new TextEncoder();
const MAX_NOTE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_METADATA_BODY_BYTES = 32 * 1024;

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

async function readObjectBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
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

function cookieMutationAllowed(request: Request): boolean {
	if (
		['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
		request.headers.get('Authorization')?.startsWith('Bearer ')
	)
		return true;
	if (!/(?:^|;\s*)r2_session=/.test(request.headers.get('Cookie') ?? '')) return true;
	return request.headers.get('Origin') === new URL(request.url).origin;
}

function requestToken(request: Request): string | null {
	const bearer = request.headers.get('Authorization');
	if (bearer?.startsWith('Bearer ')) {
		const token = bearer.slice(7);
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

async function tokenHash(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
	return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function userId(request: Request, env: Env): Promise<string | null> {
	const token = requestToken(request);
	if (!token) return null;
	const row = await env.NOTES_DB.prepare('SELECT user_id, expires_at FROM r2_webdav_sessions WHERE token_hash = ?')
		.bind(await tokenHash(token))
		.first<{ user_id: string; expires_at: string }>();
	const expiresAt = row ? Date.parse(row.expires_at) : Number.NaN;
	if (!row || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
	return row.user_id;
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
	if (!parentId) return true;
	const visited = new Set([folderId]);
	let currentId: string | null = parentId;
	while (currentId) {
		if (visited.size > 100) return false;
		if (visited.has(currentId)) return false;
		visited.add(currentId);
		const current: { parent_id: string | null } | null = await env.NOTES_DB.prepare(
			'SELECT parent_id FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?',
		)
			.bind(currentId, owner)
			.first<{ parent_id: string | null }>();
		if (!current) return false;
		currentId = current.parent_id;
	}
	return true;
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
	const pageSize = Math.min(50, Math.max(1, Number.parseInt(limitParam, 10)));
	const archived = url.searchParams.get('archived') === '1' ? 1 : 0;
	// content=0|false|meta returns index rows without bodies for tree loading.
	const contentParam = (url.searchParams.get('content') ?? '1').toLowerCase();
	const includeContent = !(contentParam === '0' || contentParam === 'false' || contentParam === 'meta');
	const folderFilter = url.searchParams.get('folder');
	if (folderFilter && folderFilter !== 'root' && !isUuid(folderFilter)) {
		return error('BAD_REQUEST', 'Invalid folder ID', 400);
	}
	const offset = (page - 1) * pageSize;
	let where = 'user_id = ? AND is_archived = ?';
	const bindings: unknown[] = [owner, archived];
	if (folderFilter === 'root') where += ' AND folder_id IS NULL';
	else if (folderFilter) {
		where += ' AND folder_id = ?';
		bindings.push(folderFilter);
	}
	const select = includeContent
		? 'id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id'
		: "id, title, '' AS content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id";
	const [rows, count] = await Promise.all([
		env.NOTES_DB.prepare(
			`SELECT ${select}
			 FROM r2_webdav_notes WHERE ${where}
			 ORDER BY is_pinned DESC, updated_at DESC LIMIT ? OFFSET ?`,
		)
			.bind(...bindings, pageSize, offset)
			.all<NoteRow>(),
		env.NOTES_DB.prepare(`SELECT COUNT(*) AS total FROM r2_webdav_notes WHERE ${where}`)
			.bind(...bindings)
			.first<{ total: number }>(),
	]);
	const total = Number(count?.total ?? 0);
	return data({
		items: rows.results.map(note),
		page,
		pageSize,
		total,
		hasMore: offset + rows.results.length < total,
	} satisfies NotePage);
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
	if (input.folderId !== undefined && typeof input.folderId !== 'string')
		return error('BAD_REQUEST', 'Invalid folder ID', 400);
	if (input.id !== undefined && !isUuid(input.id)) return error('BAD_REQUEST', 'Invalid note ID', 400);
	const title = input.title?.trim() || 'Untitled note';
	if (title.length > 200) return error('BAD_REQUEST', 'Note title is too long', 400);
	const folderId = input.folderId ?? null;
	if (folderId && (!isUuid(folderId) || !(await folderExists(env, owner, folderId)))) {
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
	} catch {
		return error('CONFLICT', 'A note with this ID already exists', 409);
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
	if (input.title !== undefined && (!input.title.trim() || input.title.trim().length > 200)) {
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
		if (input.folderId && (!isUuid(input.folderId) || !(await folderExists(env, owner, input.folderId)))) {
			return error('BAD_REQUEST', 'Folder not found', 400);
		}
		updates.push('folder_id = ?');
		values.push(input.folderId);
	}
	if (!updates.length) return error('BAD_REQUEST', 'No note changes supplied', 400);
	const now = new Date().toISOString();
	updates.push('updated_at = ?');
	values.push(now);
	// Only content edits count as an "access"; pin/archive/move must not pollute recency.
	if (input.title !== undefined || input.content !== undefined) {
		updates.push('accessed_at = ?');
		values.push(now);
	}
	values.push(id, owner);
	const changed = await env.NOTES_DB.prepare(
		`UPDATE r2_webdav_notes SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`,
	)
		.bind(...values)
		.run();
	if (!(changed.meta.changes ?? 0)) return error('NOT_FOUND', 'Note not found', 404);
	const row = await env.NOTES_DB.prepare(
		'SELECT id, title, content, is_pinned, is_archived, created_at, updated_at, accessed_at, folder_id FROM r2_webdav_notes WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<NoteRow>();
	return data(note(row!));
}

async function listFolders(env: Env, owner: string): Promise<Response> {
	const rows = await env.NOTES_DB.prepare(
		`SELECT f.id, f.name, f.parent_id, f.created_at, f.updated_at, COUNT(n.id) AS note_count
		 FROM r2_webdav_note_folders f
		 LEFT JOIN r2_webdav_notes n ON n.folder_id = f.id AND n.user_id = f.user_id AND n.is_archived = 0
		 WHERE f.user_id = ?
		 GROUP BY f.id, f.name, f.parent_id, f.created_at, f.updated_at
		 ORDER BY f.name COLLATE NOCASE, f.id`,
	)
		.bind(owner)
		.all<FolderRow>();
	return data(rows.results.map(folder));
}

async function createFolder(request: Request, env: Env, owner: string): Promise<Response> {
	const input = await readObjectBody(request, MAX_METADATA_BODY_BYTES);
	if (input instanceof Response) return input;
	if (typeof input.name !== 'string') return error('BAD_REQUEST', 'Invalid folder name', 400);
	if (input.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string')
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	const name = input.name.replace(/\s+/g, ' ').trim();
	const parentId = input.parentId ?? null;
	if (!name || name.length > 100)
		return error('BAD_REQUEST', 'A folder name between 1 and 100 characters is required', 400);
	if (parentId && !isUuid(parentId)) return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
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
	} catch {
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
	if (input.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string')
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	if (input.parentId && !isUuid(input.parentId)) {
		return error('BAD_REQUEST', 'Invalid parent folder ID', 400);
	}
	const current = await env.NOTES_DB.prepare(
		'SELECT id, name, parent_id FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<Pick<FolderRow, 'id' | 'name' | 'parent_id'>>();
	if (!current) return error('NOT_FOUND', 'Folder not found', 404);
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
	const now = new Date().toISOString();
	try {
		const result = await env.NOTES_DB.prepare(
			'UPDATE r2_webdav_note_folders SET name = ?, parent_id = ?, updated_at = ? WHERE id = ? AND user_id = ?',
		)
			.bind(name, parentId, now, id, owner)
			.run();
		if (!(result.meta.changes ?? 0)) return error('NOT_FOUND', 'Folder not found', 404);
	} catch {
		return error('CONFLICT', 'A folder with this name already exists', 409);
	}
	const row = await env.NOTES_DB.prepare(
		`SELECT f.id, f.name, f.parent_id, f.created_at, f.updated_at, COUNT(n.id) AS note_count
		 FROM r2_webdav_note_folders f
		 LEFT JOIN r2_webdav_notes n ON n.folder_id = f.id AND n.user_id = f.user_id AND n.is_archived = 0
		 WHERE f.id = ? AND f.user_id = ?
		 GROUP BY f.id, f.name, f.parent_id, f.created_at, f.updated_at`,
	)
		.bind(id, owner)
		.first<FolderRow>();
	return data(folder(row!));
}

async function deleteFolder(env: Env, owner: string, id: string): Promise<Response> {
	const existing = await env.NOTES_DB.prepare(
		'SELECT parent_id FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?',
	)
		.bind(id, owner)
		.first<{ parent_id: string | null }>();
	if (!existing) return error('NOT_FOUND', 'Folder not found', 404);
	const now = new Date().toISOString();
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
	await env.NOTES_DB.batch([
		env.NOTES_DB.prepare(
			'UPDATE r2_webdav_notes SET folder_id = ?, updated_at = ? WHERE folder_id = ? AND user_id = ?',
		).bind(existing.parent_id, now, id, owner),
		env.NOTES_DB.prepare('UPDATE r2_webdav_note_folders SET parent_id = ? WHERE parent_id = ? AND user_id = ?').bind(
			existing.parent_id,
			id,
			owner,
		),
		env.NOTES_DB.prepare('DELETE FROM r2_webdav_note_folders WHERE id = ? AND user_id = ?').bind(id, owner),
	]);
	return data({ deleted: true });
}

async function deleteNote(env: Env, owner: string, id: string): Promise<Response> {
	const result = await env.NOTES_DB.prepare('DELETE FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
		.bind(id, owner)
		.run();
	if (!(result.meta.changes ?? 0)) return error('NOT_FOUND', 'Note not found', 404);
	return data({ deleted: true });
}

export const onRequest: PagesFunction<Env> = async ({ request, env, params }) => {
	try {
		if (!cookieMutationAllowed(request)) return error('FORBIDDEN', 'Request origin is not allowed', 403);
		const owner = await userId(request, env);
		if (!owner) return error('UNAUTHORIZED', 'Authentication required', 401);
		const rawId = (
			Array.isArray(params.id) ? params.id : typeof params.id === 'string' ? params.id.split('/') : []
		).filter(Boolean);
		if (rawId[0] === 'folders') {
			if (rawId.length > 2) return error('NOT_FOUND', 'Folder endpoint not found', 404);
			const folderId = rawId[1];
			if (folderId && !isUuid(folderId)) return error('BAD_REQUEST', 'Invalid folder ID', 400);
			if (!folderId && request.method === 'GET') return listFolders(env, owner);
			if (!folderId && request.method === 'POST') return createFolder(request, env, owner);
			if (folderId && request.method === 'PATCH') return renameFolder(request, env, owner, folderId);
			if (folderId && request.method === 'DELETE') return deleteFolder(env, owner, folderId);
			return error('NOT_FOUND', 'Folder endpoint not found', 404);
		}
		if (rawId.length > 1) return error('NOT_FOUND', 'Notes endpoint not found', 404);
		const id = rawId[0] || null;
		if (id && !isUuid(id)) return error('BAD_REQUEST', 'Invalid note ID', 400);
		if (!id && request.method === 'GET') return listNotes(request, env, owner);
		if (!id && request.method === 'POST') return createNote(request, env, owner);
		if (id && request.method === 'GET') return getNote(env, owner, id);
		if (id && request.method === 'PATCH') return updateNote(request, env, owner, id);
		if (id && request.method === 'DELETE') return deleteNote(env, owner, id);
		return error('NOT_FOUND', 'Notes endpoint not found', 404);
	} catch (cause) {
		console.error('Pages notes function failed', cause);
		return error('INTERNAL_ERROR', 'Notes database is unavailable', 500);
	}
};
