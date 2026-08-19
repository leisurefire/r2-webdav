import { isSessionToken, type DeviceSession } from '@r2-webdav/shared-types';
import { DEFAULT_USER, type Env } from '../env';

const encoder = new TextEncoder();
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_REFRESH_INTERVAL_MS = 5 * 60_000;
const SESSION_TABLE = 'r2_webdav_sessions';
const LOGIN_ATTEMPT_TABLE = 'r2_webdav_login_attempts';
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_BLOCK_MS = 15 * 60_000;
const MAX_LOGIN_FAILURES = 5;
let schemaInitialized = false;

export class DatabaseSetupError extends Error {}

export interface SessionContext {
	id: string;
	token: string;
	userId: string;
	expiresAt: string;
	refreshed: boolean;
}

interface SessionRow {
	id: string;
	user_id: string;
	device_name: string;
	browser: string;
	platform: string;
	device_type: DeviceSession['type'];
	ip: string | null;
	created_at: string;
	last_seen_at: string;
	expires_at: string;
}

function timingSafeEqual(left: string, right: string): boolean {
	const a = encoder.encode(left);
	const b = encoder.encode(right);
	let mismatch = a.length ^ b.length;
	const length = Math.max(a.length, b.length);
	for (let index = 0; index < length; index += 1) mismatch |= (a[index] ?? 0) ^ (b[index] ?? 0);
	return mismatch === 0;
}

function base64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function hashToken(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
	return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export async function ensureDatabase(env: Env): Promise<void> {
	if (!env.NOTES_DB) throw new DatabaseSetupError('D1 binding NOTES_DB is missing');
	if (schemaInitialized) return;
	try {
		await env.NOTES_DB.batch([
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS ${SESSION_TABLE} (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				device_name TEXT NOT NULL,
				browser TEXT NOT NULL,
				platform TEXT NOT NULL,
				device_type TEXT NOT NULL,
				ip TEXT,
				user_agent TEXT,
				created_at TEXT NOT NULL,
				last_seen_at TEXT NOT NULL,
				expires_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(
				`CREATE INDEX IF NOT EXISTS r2_webdav_sessions_user_expiry ON ${SESSION_TABLE}(user_id, expires_at)`,
			),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS ${LOGIN_ATTEMPT_TABLE} (
				key_hash TEXT PRIMARY KEY,
				failures INTEGER NOT NULL,
				window_started_at TEXT NOT NULL,
				blocked_until TEXT,
				updated_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_notes (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				title TEXT NOT NULL,
				content TEXT NOT NULL DEFAULT '',
				is_pinned INTEGER NOT NULL DEFAULT 0,
				is_archived INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				accessed_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_note_folders (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				name TEXT NOT NULL COLLATE NOCASE,
				parent_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_user_order ON r2_webdav_notes(user_id, is_archived, is_pinned DESC, updated_at DESC)',
			),
		]);
		const noteColumns = await env.NOTES_DB.prepare('PRAGMA table_info(r2_webdav_notes)').all<{ name: string }>();
		if (!noteColumns.results.some((column) => column.name === 'folder_id')) {
			await env.NOTES_DB.prepare(
				'ALTER TABLE r2_webdav_notes ADD COLUMN folder_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL',
			).run();
		}
		if (!noteColumns.results.some((column) => column.name === 'ai_chats')) {
			await env.NOTES_DB.prepare("ALTER TABLE r2_webdav_notes ADD COLUMN ai_chats TEXT NOT NULL DEFAULT '[]'").run();
		}
		const folderColumns = await env.NOTES_DB.prepare('PRAGMA table_info(r2_webdav_note_folders)').all<{
			name: string;
		}>();
		if (!folderColumns.results.some((column) => column.name === 'parent_id')) {
			await env.NOTES_DB.prepare(
				'ALTER TABLE r2_webdav_note_folders ADD COLUMN parent_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL',
			).run();
		}
		await env.NOTES_DB.prepare(
			'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder ON r2_webdav_notes(user_id, folder_id, is_archived, updated_at DESC)',
		).run();
		await env.NOTES_DB.prepare(
			'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC)',
		).run();
		await env.NOTES_DB.prepare(
			'CREATE INDEX IF NOT EXISTS r2_webdav_note_folders_parent ON r2_webdav_note_folders(user_id, parent_id, name COLLATE NOCASE)',
		).run();
		await env.NOTES_DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS r2_webdav_note_folders_sibling_name ON r2_webdav_note_folders(user_id, COALESCE(parent_id, ''), name COLLATE NOCASE)",
		).run();
		schemaInitialized = true;
	} catch (error) {
		throw new DatabaseSetupError(error instanceof Error ? error.message : 'D1 schema initialization failed');
	}
}

async function loginAttemptKey(request: Request): Promise<string> {
	const address = request.headers.get('CF-Connecting-IP') ?? 'unknown';
	return hashToken(`login:${address.slice(0, 100)}`);
}

export async function loginRetryAfter(request: Request, env: Env): Promise<number> {
	await ensureDatabase(env);
	const key = await loginAttemptKey(request);
	const row = await env.NOTES_DB.prepare(
		`SELECT window_started_at, blocked_until FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`,
	)
		.bind(key)
		.first<{ window_started_at: string; blocked_until: string | null }>();
	if (!row) return 0;
	const now = Date.now();
	const blockedUntil = row.blocked_until ? Date.parse(row.blocked_until) : Number.NaN;
	if (Number.isFinite(blockedUntil) && blockedUntil > now) return Math.max(1, Math.ceil((blockedUntil - now) / 1_000));
	const windowStarted = Date.parse(row.window_started_at);
	if (!Number.isFinite(windowStarted) || now - windowStarted >= LOGIN_WINDOW_MS) {
		await env.NOTES_DB.prepare(`DELETE FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`).bind(key).run();
	}
	return 0;
}

export async function recordLoginFailure(request: Request, env: Env): Promise<number> {
	await ensureDatabase(env);
	const key = await loginAttemptKey(request);
	const now = new Date();
	const nowIso = now.toISOString();
	const windowCutoff = new Date(now.getTime() - LOGIN_WINDOW_MS).toISOString();
	const proposedBlockedUntil = new Date(now.getTime() + LOGIN_BLOCK_MS).toISOString();
	await env.NOTES_DB.prepare(
		`INSERT INTO ${LOGIN_ATTEMPT_TABLE} (key_hash, failures, window_started_at, blocked_until, updated_at)
		 VALUES (?, 1, ?, NULL, ?)
		 ON CONFLICT(key_hash) DO UPDATE SET
		 failures = CASE WHEN window_started_at <= ? THEN 1 ELSE failures + 1 END,
		 window_started_at = CASE WHEN window_started_at <= ? THEN excluded.window_started_at ELSE window_started_at END,
		 blocked_until = CASE
		   WHEN window_started_at <= ? THEN NULL
		   WHEN failures + 1 >= ? THEN ?
		   ELSE blocked_until
		 END,
		 updated_at = excluded.updated_at`,
	)
		.bind(key, nowIso, nowIso, windowCutoff, windowCutoff, windowCutoff, MAX_LOGIN_FAILURES, proposedBlockedUntil)
		.run();
	const row = await env.NOTES_DB.prepare(`SELECT blocked_until FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`)
		.bind(key)
		.first<{ blocked_until: string | null }>();
	const blockedUntil = row?.blocked_until ? Date.parse(row.blocked_until) : Number.NaN;
	return Number.isFinite(blockedUntil) && blockedUntil > now.getTime()
		? Math.max(1, Math.ceil((blockedUntil - now.getTime()) / 1_000))
		: 0;
}

export async function clearLoginFailures(request: Request, env: Env): Promise<void> {
	await ensureDatabase(env);
	await env.NOTES_DB.prepare(`DELETE FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`)
		.bind(await loginAttemptKey(request))
		.run();
}

function deviceDetails(
	request: Request,
): Omit<DeviceSession, 'id' | 'createdAt' | 'lastSeenAt' | 'expiresAt' | 'current'> {
	const userAgent = request.headers.get('User-Agent') ?? '';
	const platformHeader = request.headers.get('Sec-CH-UA-Platform')?.replaceAll('"', '');
	const platform =
		platformHeader ||
		(/Windows/i.test(userAgent)
			? 'Windows'
			: /Android/i.test(userAgent)
				? 'Android'
				: /iPhone|iPad|iPod/i.test(userAgent)
					? 'iOS'
					: /Mac OS/i.test(userAgent)
						? 'macOS'
						: /Linux/i.test(userAgent)
							? 'Linux'
							: 'Unknown');
	const browser = /Edg\//i.test(userAgent)
		? 'Edge'
		: /Firefox\//i.test(userAgent)
			? 'Firefox'
			: /Chrome\//i.test(userAgent)
				? 'Chrome'
				: /Safari\//i.test(userAgent)
					? 'Safari'
					: 'Browser';
	const type: DeviceSession['type'] = /iPad|Tablet/i.test(userAgent)
		? 'tablet'
		: /Mobile|Android|iPhone/i.test(userAgent)
			? 'mobile'
			: userAgent
				? 'desktop'
				: 'unknown';
	return {
		name: `${browser} on ${platform}`,
		browser,
		platform,
		type,
		ip: request.headers.get('CF-Connecting-IP') ?? undefined,
	};
}

export function sessionCookie(token: string, maxAge = SESSION_TTL_SECONDS): string {
	return `r2_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

export async function createSession(request: Request, env: Env): Promise<SessionContext> {
	await ensureDatabase(env);
	const id = crypto.randomUUID();
	const secret = new Uint8Array(32);
	crypto.getRandomValues(secret);
	const token = `${id}.${base64Url(secret)}`;
	const now = new Date();
	const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
	const device = deviceDetails(request);
	await env.NOTES_DB.prepare(
		`INSERT INTO ${SESSION_TABLE}
			(id, user_id, token_hash, device_name, browser, platform, device_type, ip, user_agent, created_at, last_seen_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			id,
			DEFAULT_USER,
			await hashToken(token),
			device.name,
			device.browser,
			device.platform,
			device.type,
			device.ip ?? null,
			request.headers.get('User-Agent')?.slice(0, 512) ?? null,
			now.toISOString(),
			now.toISOString(),
			expiresAt,
		)
		.run();
	return { id, token, userId: DEFAULT_USER, expiresAt, refreshed: true };
}

export function getRequestToken(request: Request): string | null {
	const bearer = request.headers.get('Authorization');
	if (bearer?.startsWith('Bearer ')) {
		const token = bearer.slice(7);
		return isSessionToken(token) ? token : null;
	}
	const match = request.headers.get('Cookie')?.match(/(?:^|;\s*)r2_session=([^;]+)/);
	if (!match) return null;
	try {
		const token = decodeURIComponent(match[1]);
		return isSessionToken(token) ? token : null;
	} catch {
		return null;
	}
}

export async function authorizeSession(request: Request, env: Env): Promise<SessionContext | null> {
	const token = getRequestToken(request);
	if (!token) return null;
	await ensureDatabase(env);
	const row = await env.NOTES_DB.prepare(
		`SELECT id, user_id, last_seen_at, expires_at FROM ${SESSION_TABLE} WHERE token_hash = ?`,
	)
		.bind(await hashToken(token))
		.first<{ id: string; user_id: string; last_seen_at: string; expires_at: string }>();
	if (!row) return null;
	const expiresAtTime = Date.parse(row.expires_at);
	if (!Number.isFinite(expiresAtTime) || expiresAtTime <= Date.now()) {
		await env.NOTES_DB.prepare(`DELETE FROM ${SESSION_TABLE} WHERE id = ?`).bind(row.id).run();
		return null;
	}
	const lastSeenAt = Date.parse(row.last_seen_at);
	const refreshed = !Number.isFinite(lastSeenAt) || Date.now() - lastSeenAt >= SESSION_REFRESH_INTERVAL_MS;
	let expiresAt = row.expires_at;
	if (refreshed) {
		const now = new Date().toISOString();
		expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
		await env.NOTES_DB.prepare(
			`UPDATE ${SESSION_TABLE} SET last_seen_at = ?, expires_at = ?, ip = COALESCE(?, ip) WHERE id = ?`,
		)
			.bind(now, expiresAt, request.headers.get('CF-Connecting-IP'), row.id)
			.run();
	}
	return { id: row.id, token, userId: row.user_id, expiresAt, refreshed };
}

export async function revokeRequestSession(request: Request, env: Env): Promise<void> {
	const token = getRequestToken(request);
	if (!token) return;
	await ensureDatabase(env);
	await env.NOTES_DB.prepare(`DELETE FROM ${SESSION_TABLE} WHERE token_hash = ?`)
		.bind(await hashToken(token))
		.run();
}

export async function listSessions(env: Env, currentId: string, userId = DEFAULT_USER): Promise<DeviceSession[]> {
	await ensureDatabase(env);
	await env.NOTES_DB.prepare(`DELETE FROM ${SESSION_TABLE} WHERE expires_at <= ?`).bind(new Date().toISOString()).run();
	const result = await env.NOTES_DB.prepare(
		`SELECT id, user_id, device_name, browser, platform, device_type, ip, created_at, last_seen_at, expires_at
			FROM ${SESSION_TABLE} WHERE user_id = ? ORDER BY last_seen_at DESC`,
	)
		.bind(userId)
		.all<SessionRow>();
	return result.results.map((row) => ({
		id: row.id,
		name: row.device_name,
		browser: row.browser,
		platform: row.platform,
		type: row.device_type,
		ip: row.ip ?? undefined,
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
		expiresAt: row.expires_at,
		current: row.id === currentId,
	}));
}

export async function revokeSession(env: Env, id: string, userId = DEFAULT_USER): Promise<boolean> {
	await ensureDatabase(env);
	const result = await env.NOTES_DB.prepare(`DELETE FROM ${SESSION_TABLE} WHERE id = ? AND user_id = ?`)
		.bind(id, userId)
		.run();
	return (result.meta.changes ?? 0) > 0;
}

export function verifyCredentials(username: string, password: string, env: Env): boolean {
	if (!env.USERNAME || !env.PASSWORD) return false;
	// Evaluate both comparisons so a wrong username does not skip password
	// work and create an avoidable credential-enumeration timing signal.
	const usernameMatches = timingSafeEqual(username, env.USERNAME);
	const passwordMatches = timingSafeEqual(password, env.PASSWORD);
	return Boolean(username && password) && usernameMatches && passwordMatches;
}

export function verifyBasic(header: string | null, env: Env): boolean {
	if (!header?.startsWith('Basic ')) return false;
	try {
		const decoded = atob(header.slice(6));
		const split = decoded.indexOf(':');
		return split >= 0 && verifyCredentials(decoded.slice(0, split), decoded.slice(split + 1), env);
	} catch {
		return false;
	}
}

export async function isDavAuthorized(request: Request, env: Env): Promise<boolean> {
	return verifyBasic(request.headers.get('Authorization'), env) || (await authorizeSession(request, env)) !== null;
}
