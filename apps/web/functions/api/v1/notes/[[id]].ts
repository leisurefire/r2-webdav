import { authenticatedUser, cookieMutationAllowed, withSessionHeaders } from '../../../_shared/session';
import { handleNotes } from '../../../../../dav-worker/src/notes';
import { jsonError } from '../../../../../dav-worker/src/shared/http';

interface Env {
	NOTES_DB: D1Database;
}

export const onRequest = withSessionHeaders<Env>(async ({ request, env, params }, responseHeaders) => {
	for (const [name, value] of Object.entries({
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer',
		'X-Frame-Options': 'DENY',
	}))
		responseHeaders.set(name, value);
	try {
		if (!cookieMutationAllowed(request)) return jsonError('FORBIDDEN', 'Request origin is not allowed', 403);
		const owner = await authenticatedUser(request, env, responseHeaders);
		if (!owner) return jsonError('UNAUTHORIZED', 'Authentication required', 401);
		const rawId = (
			Array.isArray(params.id) ? params.id : typeof params.id === 'string' ? params.id.split('/') : []
		).filter(Boolean);
		return await handleNotes(request, env, owner, rawId);
	} catch (cause) {
		console.error('Pages notes function failed', cause);
		return jsonError('INTERNAL_ERROR', 'Notes database is unavailable', 500);
	} finally {
		try {
			await request.body?.cancel();
		} catch {
			/* Already consumed. */
		}
	}
});
