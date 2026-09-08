import {
	getRequestToken,
	sessionTokenHash,
	SESSION_REFRESH_INTERVAL_MS,
	SESSION_TTL_SECONDS,
	sessionCookie,
} from '@r2-webdav/shared-types';

export interface SessionDatabaseEnv {
	NOTES_DB: D1Database;
}

export { cookieMutationAllowed } from '@r2-webdav/shared-types';

/** Resolve a valid Worker session without duplicating auth logic across Pages functions. */
export async function authenticatedUser(
	request: Request,
	env: SessionDatabaseEnv,
	responseHeaders: Headers,
): Promise<string | null> {
	const token = getRequestToken(request);
	if (!token) return null;
	const hash = await sessionTokenHash(token);
	const row = await env.NOTES_DB.prepare(
		'SELECT user_id, expires_at, last_seen_at FROM r2_webdav_sessions WHERE token_hash = ?',
	)
		.bind(hash)
		.first<{ user_id: string; expires_at: string; last_seen_at: string }>();
	const expiresAt = row ? Date.parse(row.expires_at) : Number.NaN;
	const now = Date.now();
	if (!row || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
	const lastSeenAt = Date.parse(row.last_seen_at);
	if (!Number.isFinite(lastSeenAt) || now - lastSeenAt >= SESSION_REFRESH_INTERVAL_MS) {
		const timestamp = new Date(now).toISOString();
		const updated = await env.NOTES_DB.prepare(
			`UPDATE r2_webdav_sessions
			 SET last_seen_at = CASE WHEN julianday(last_seen_at) > julianday(?) THEN last_seen_at ELSE ? END,
			     expires_at = MAX(expires_at, ?)
			 WHERE token_hash = ? AND expires_at > ?`,
		)
			.bind(timestamp, timestamp, new Date(now + SESSION_TTL_SECONDS * 1_000).toISOString(), hash, timestamp)
			.run();
		// A session revoked between the read and refresh must stay revoked.
		if (!(updated.meta.changes ?? 0)) return null;
		responseHeaders.set('Set-Cookie', sessionCookie(token));
	}
	return row.user_id;
}

/** Apply renewal cookies to every outcome, including validation and streaming responses. */
export function withSessionHeaders<Env>(
	handler: (context: Parameters<PagesFunction<Env>>[0], responseHeaders: Headers) => Promise<Response>,
): PagesFunction<Env> {
	return async (context) => {
		const headers = new Headers();
		const response = await handler(context, headers);
		headers.forEach((value, key) => response.headers.set(key, value));
		return response;
	};
}
