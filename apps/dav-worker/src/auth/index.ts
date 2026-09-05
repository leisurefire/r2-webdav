import {
	isSessionToken,
	SESSION_TTL_SECONDS,
	SESSION_REFRESH_INTERVAL_MS,
	type DeviceSession,
} from '@r2-webdav/shared-types';
import { DEFAULT_USER, type Env } from '../env';

const encoder = new TextEncoder();
export { SESSION_TTL_SECONDS, SESSION_REFRESH_INTERVAL_MS, sessionCookie } from '@r2-webdav/shared-types';
const SESSION_TABLE = 'r2_webdav_sessions';
const LOGIN_ATTEMPT_TABLE = 'r2_webdav_login_attempts';
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_BLOCK_MS = 15 * 60_000;
const MAX_LOGIN_FAILURES = 5;
const MAX_SESSIONS_PER_USER = 100;
const MAX_NOTE_FOLDER_DEPTH = 100;
const databaseInitializations = new WeakMap<D1Database, Promise<void>>();
const loginCleanupTimes = new WeakMap<D1Database, number>();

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
	const existing = databaseInitializations.get(env.NOTES_DB);
	if (existing) return existing;
	const initialization = initializeDatabase(env).catch((error) => {
		databaseInitializations.delete(env.NOTES_DB);
		throw error;
	});
	databaseInitializations.set(env.NOTES_DB, initialization);
	return initialization;
}

async function initializeDatabase(env: Env): Promise<void> {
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
			env.NOTES_DB.prepare(
				`CREATE INDEX IF NOT EXISTS r2_webdav_login_attempts_updated ON ${LOGIN_ATTEMPT_TABLE}(updated_at)`,
			),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_ai_rate_limits (
				key_hash TEXT PRIMARY KEY,
				window_started_at INTEGER NOT NULL,
				requests INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_ai_rate_limits_updated ON r2_webdav_ai_rate_limits(updated_at)',
			),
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
			'CREATE INDEX IF NOT EXISTS r2_webdav_notes_user_order_stable ON r2_webdav_notes(user_id, is_archived, is_pinned DESC, updated_at DESC, id DESC)',
		).run();
		await env.NOTES_DB.prepare(
			'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order_stable ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC, id DESC)',
		).run();
		await env.NOTES_DB.prepare(
			'CREATE INDEX IF NOT EXISTS r2_webdav_note_folders_parent ON r2_webdav_note_folders(user_id, parent_id, name COLLATE NOCASE)',
		).run();
		await env.NOTES_DB.prepare(
			"CREATE UNIQUE INDEX IF NOT EXISTS r2_webdav_note_folders_sibling_name ON r2_webdav_note_folders(user_id, COALESCE(parent_id, ''), name COLLATE NOCASE)",
		).run();
		await env.NOTES_DB.batch([
			env.NOTES_DB.prepare(`CREATE TRIGGER IF NOT EXISTS r2_webdav_folder_parent_insert
				BEFORE INSERT ON r2_webdav_note_folders BEGIN
					SELECT RAISE(ABORT, 'invalid folder parent') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
						SELECT 1 FROM r2_webdav_note_folders WHERE id = NEW.parent_id AND user_id = NEW.user_id
					);
					SELECT RAISE(ABORT, 'folder depth limit') WHERE (
						WITH RECURSIVE ancestors(id, parent_id, depth) AS (
							SELECT id, parent_id, 1 FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION ALL
							SELECT folder.id, folder.parent_id, ancestors.depth + 1
							FROM r2_webdav_note_folders folder JOIN ancestors ON folder.id = ancestors.parent_id
							WHERE folder.user_id = NEW.user_id AND ancestors.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						)
						SELECT COALESCE(MAX(depth), 0) + 1 FROM ancestors
					) > ${MAX_NOTE_FOLDER_DEPTH};
				END`),
			env.NOTES_DB.prepare(`CREATE TRIGGER IF NOT EXISTS r2_webdav_folder_parent_update
				BEFORE UPDATE OF parent_id, user_id ON r2_webdav_note_folders BEGIN
					SELECT RAISE(ABORT, 'invalid folder parent') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
						SELECT 1 FROM r2_webdav_note_folders WHERE id = NEW.parent_id AND user_id = NEW.user_id
					);
					SELECT RAISE(ABORT, 'folder cycle') WHERE NEW.parent_id IS NOT NULL AND EXISTS (
						WITH RECURSIVE ancestors(id, parent_id) AS (
							SELECT id, parent_id FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION
							SELECT folder.id, folder.parent_id FROM r2_webdav_note_folders folder
							JOIN ancestors ON folder.id = ancestors.parent_id WHERE folder.user_id = NEW.user_id
						)
						SELECT 1 FROM ancestors WHERE id = NEW.id
					);
					SELECT RAISE(ABORT, 'folder depth limit') WHERE (
						WITH RECURSIVE
						ancestors(id, parent_id, depth) AS (
							SELECT id, parent_id, 1 FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION ALL
							SELECT folder.id, folder.parent_id, ancestors.depth + 1
							FROM r2_webdav_note_folders folder JOIN ancestors ON folder.id = ancestors.parent_id
							WHERE folder.user_id = NEW.user_id AND ancestors.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						),
						descendants(id, depth) AS (
							SELECT NEW.id, 1
							UNION ALL
							SELECT folder.id, descendants.depth + 1
							FROM r2_webdav_note_folders folder JOIN descendants ON folder.parent_id = descendants.id
							WHERE folder.user_id = NEW.user_id AND descendants.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						)
						SELECT COALESCE((SELECT MAX(depth) FROM ancestors), 0) +
						       COALESCE((SELECT MAX(depth) FROM descendants), 1)
					) > ${MAX_NOTE_FOLDER_DEPTH};
				END`),
		]);
	} catch (error) {
		throw new DatabaseSetupError(error instanceof Error ? error.message : 'D1 schema initialization failed');
	}
}

async function loginAttemptKey(request: Request): Promise<string> {
	const address = request.headers.get('CF-Connecting-IP') ?? 'unknown';
	return hashToken(`login:${address.slice(0, 100)}`);
}

async function maybePruneLoginAttempts(env: Env): Promise<void> {
	const now = Date.now();
	if (now - (loginCleanupTimes.get(env.NOTES_DB) ?? 0) < 5 * 60_000) return;
	loginCleanupTimes.set(env.NOTES_DB, now);
	const cutoff = new Date(now - 24 * 60 * 60_000).toISOString();
	try {
		await env.NOTES_DB.prepare(
			`DELETE FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash IN (
				SELECT key_hash FROM ${LOGIN_ATTEMPT_TABLE} WHERE updated_at <= ? ORDER BY updated_at LIMIT 100
			)`,
		)
			.bind(cutoff)
			.run();
	} catch (error) {
		// Cleanup is opportunistic and must not disable authentication.
		console.error('Login-attempt cleanup failed', error);
	}
}

interface LoginAttemptState {
	retryAfter: number;
	hasFailures: boolean;
}

async function loginAttemptState(request: Request, env: Env): Promise<LoginAttemptState> {
	await ensureDatabase(env);
	await maybePruneLoginAttempts(env);
	const key = await loginAttemptKey(request);
	const row = await env.NOTES_DB.prepare(
		`SELECT window_started_at, blocked_until FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`,
	)
		.bind(key)
		.first<{ window_started_at: string; blocked_until: string | null }>();
	if (!row) return { retryAfter: 0, hasFailures: false };
	const now = Date.now();
	const blockedUntil = row.blocked_until ? Date.parse(row.blocked_until) : Number.NaN;
	if (Number.isFinite(blockedUntil) && blockedUntil > now) {
		return { retryAfter: Math.max(1, Math.ceil((blockedUntil - now) / 1_000)), hasFailures: true };
	}
	const windowStarted = Date.parse(row.window_started_at);
	if (!Number.isFinite(windowStarted) || now - windowStarted >= LOGIN_WINDOW_MS) {
		await env.NOTES_DB.prepare(`DELETE FROM ${LOGIN_ATTEMPT_TABLE} WHERE key_hash = ?`).bind(key).run();
		return { retryAfter: 0, hasFailures: false };
	}
	return { retryAfter: 0, hasFailures: true };
}

export async function loginRetryAfter(request: Request, env: Env): Promise<number> {
	return (await loginAttemptState(request, env)).retryAfter;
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
	const userAgent = (request.headers.get('User-Agent') ?? '').slice(0, 512);
	const platformHeader = request.headers.get('Sec-CH-UA-Platform')?.replaceAll('"', '').trim().slice(0, 100);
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
		name: `${browser} on ${platform}`.slice(0, 220),
		browser,
		platform,
		type,
		ip: request.headers.get('CF-Connecting-IP')?.slice(0, 100) || undefined,
	};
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
	const insert = env.NOTES_DB.prepare(
		`INSERT INTO ${SESSION_TABLE}
			(id, user_id, token_hash, device_name, browser, platform, device_type, ip, user_agent, created_at, last_seen_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).bind(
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
	);
	// Prune after insertion so concurrent logins converge on the bound and the
	// newly-created session is always retained. D1 batch executes transactionally.
	const prune = env.NOTES_DB.prepare(
		`DELETE FROM ${SESSION_TABLE}
		 WHERE user_id = ? AND id != ? AND (
			expires_at <= ? OR id NOT IN (
			SELECT id FROM ${SESSION_TABLE} WHERE user_id = ? AND id != ? AND expires_at > ?
			ORDER BY last_seen_at DESC, created_at DESC, id DESC LIMIT ?
			)
		 )`,
	).bind(DEFAULT_USER, id, now.toISOString(), DEFAULT_USER, id, now.toISOString(), MAX_SESSIONS_PER_USER - 1);
	await env.NOTES_DB.batch([insert, prune]);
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
		const renewed = await env.NOTES_DB.prepare(
			`UPDATE ${SESSION_TABLE}
			 SET last_seen_at = MAX(last_seen_at, ?), expires_at = MAX(expires_at, ?), ip = COALESCE(?, ip)
			 WHERE id = ? AND expires_at > ? RETURNING expires_at`,
		)
			.bind(now, expiresAt, request.headers.get('CF-Connecting-IP')?.slice(0, 100) ?? null, row.id, now)
			.first<{ expires_at: string }>();
		// A revoke between the initial read and renewal must not authorize this
		// request. Concurrent refreshes also must not shorten the stored lifetime.
		if (!renewed) return null;
		expiresAt = renewed.expires_at;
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
			FROM ${SESSION_TABLE} WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT ?`,
	)
		.bind(userId, MAX_SESSIONS_PER_USER)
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
	if (!header?.startsWith('Basic ') || header.length > 4_096) return false;
	try {
		const decoded = atob(header.slice(6));
		const split = decoded.indexOf(':');
		return split >= 0 && verifyCredentials(decoded.slice(0, split), decoded.slice(split + 1), env);
	} catch {
		return false;
	}
}

export interface DavAuthorization {
	authorized: boolean;
	retryAfter: number;
}

export async function authorizeDav(request: Request, env: Env): Promise<DavAuthorization> {
	const authorization = request.headers.get('Authorization');
	if (authorization?.startsWith('Basic ')) {
		// Check the IP-level block before credentials. Otherwise an attacker that
		// guesses correctly on the threshold request bypasses the enforced delay.
		const attempt = await loginAttemptState(request, env);
		if (attempt.retryAfter > 0) return { authorized: false, retryAfter: attempt.retryAfter };
		if (verifyBasic(authorization, env)) {
			if (attempt.hasFailures) await clearLoginFailures(request, env);
			return { authorized: true, retryAfter: 0 };
		}
		return { authorized: false, retryAfter: await recordLoginFailure(request, env) };
	}
	if ((await authorizeSession(request, env)) !== null) return { authorized: true, retryAfter: 0 };
	// Anonymous probes and malformed Bearer tokens must not consume the Basic
	// credential budget. Record only an actual failed Basic authentication.
	return { authorized: false, retryAfter: 0 };
}
