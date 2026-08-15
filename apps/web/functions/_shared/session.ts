import { isSessionToken } from '@r2-webdav/shared-types';

export interface SessionDatabaseEnv {
	NOTES_DB: D1Database;
}

const encoder = new TextEncoder();

/** Apply the same cookie CSRF boundary to every Pages API function. */
export function cookieMutationAllowed(request: Request): boolean {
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

/** Resolve a valid Worker session without duplicating auth logic across Pages functions. */
export async function authenticatedUser(request: Request, env: SessionDatabaseEnv): Promise<string | null> {
	const token = requestToken(request);
	if (!token) return null;
	const row = await env.NOTES_DB.prepare('SELECT user_id, expires_at FROM r2_webdav_sessions WHERE token_hash = ?')
		.bind(await tokenHash(token))
		.first<{ user_id: string; expires_at: string }>();
	const expiresAt = row ? Date.parse(row.expires_at) : Number.NaN;
	return row && Number.isFinite(expiresAt) && expiresAt > Date.now() ? row.user_id : null;
}
