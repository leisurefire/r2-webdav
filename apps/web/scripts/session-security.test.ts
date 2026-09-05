import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_REFRESH_INTERVAL_MS, SESSION_TTL_SECONDS } from '@r2-webdav/shared-types';
import { authenticatedUser, cookieMutationAllowed, withSessionHeaders } from '../functions/_shared/session';
import { onRequest as handleNotes } from '../functions/api/v1/notes/[[id]]';
import { onRequest as handleAi } from '../functions/api/v1/ai';

const token = `10000000-0000-4000-8000-000000000001.${'a'.repeat(43)}`;
const now = Date.parse('2026-09-05T00:00:00.000Z');

function sessionDatabase({
	expiresAt = new Date(now + 60_000).toISOString(),
	lastSeenAt = new Date(now - SESSION_REFRESH_INTERVAL_MS - 1).toISOString(),
	changes = 1,
} = {}) {
	const run = vi.fn(async () => ({ meta: { changes } }));
	const bind = vi.fn(function (this: unknown) {
		return this;
	});
	const database = {
		prepare: vi.fn(() => ({
			bind,
			first: async () => ({ user_id: 'default', expires_at: expiresAt, last_seen_at: lastSeenAt }),
			run,
		})),
	} as unknown as D1Database;
	return { database, bind, run };
}

const request = () =>
	new Request('https://app.example.test/api/v1/notes', {
		headers: { Cookie: `r2_session=${token}` },
	});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe('Pages session lifecycle', () => {
	it('renews active Notes sessions with the shared inactivity lifetime and a secure cookie', async () => {
		const { database, bind, run } = sessionDatabase();
		const headers = new Headers();
		expect(await authenticatedUser(request(), { NOTES_DB: database }, headers)).toBe('default');
		expect(run).toHaveBeenCalledOnce();
		expect(bind.mock.calls[1]).toEqual([
			new Date(now).toISOString(),
			new Date(now).toISOString(),
			new Date(now + SESSION_TTL_SECONDS * 1_000).toISOString(),
			expect.stringMatching(/^[a-f0-9]{64}$/),
			new Date(now).toISOString(),
		]);
		expect(headers.get('Set-Cookie')).toBe(
			`r2_session=${token}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
		);
	});

	it('keeps hot-path authenticated reads free of writes inside the refresh interval', async () => {
		const { database, run } = sessionDatabase({ lastSeenAt: new Date(now - 1_000).toISOString() });
		const headers = new Headers();
		expect(await authenticatedUser(request(), { NOTES_DB: database }, headers)).toBe('default');
		expect(run).not.toHaveBeenCalled();
		expect(headers.has('Set-Cookie')).toBe(false);
	});

	it.each(['invalid', new Date(now).toISOString(), new Date(now - 1).toISOString()])(
		'does not revive an expired or invalid session (%s)',
		async (expiresAt) => {
			const { database, run } = sessionDatabase({ expiresAt });
			expect(await authenticatedUser(request(), { NOTES_DB: database }, new Headers())).toBeNull();
			expect(run).not.toHaveBeenCalled();
		},
	);

	it('rejects a session revoked while its refresh was pending', async () => {
		const { database } = sessionDatabase({ changes: 0 });
		const headers = new Headers();
		expect(await authenticatedUser(request(), { NOTES_DB: database }, headers)).toBeNull();
		expect(headers.has('Set-Cookie')).toBe(false);
	});

	it.each(['notes', 'ai'])('attaches renewal headers to authenticated %s validation responses', async (target) => {
		const { database } = sessionDatabase();
		const response = await (target === 'notes' ? handleNotes : handleAi)({
			request: new Request(`https://app.example.test/api/v1/${target}`, { headers: { Cookie: `r2_session=${token}` } }),
			env: { NOTES_DB: database, API_KEY: '' },
			params: { id: 'invalid-id' },
			waitUntil: () => undefined,
		} as unknown as Parameters<typeof handleAi>[0]);
		expect(response.status).toBe(target === 'notes' ? 400 : 404);
		expect(response.headers.get('Set-Cookie')).toContain(`r2_session=${token};`);
	});

	it('adds session headers without buffering or replacing a streaming response', async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('data: token\n\n'));
				controller.close();
			},
		});
		const handler = withSessionHeaders(async (_context, headers) => {
			headers.set('Set-Cookie', 'renewed');
			return new Response(stream);
		});
		const response = await handler({} as Parameters<typeof handler>[0]);
		expect(response.body).toBe(stream);
		expect(response.headers.get('Set-Cookie')).toBe('renewed');
		expect(await response.text()).toBe('data: token\n\n');
	});

	it('rejects cross-origin cookie mutations before authentication can renew them', () => {
		expect(
			cookieMutationAllowed(
				new Request(request(), {
					method: 'POST',
					headers: { Cookie: `r2_session=${token}`, Origin: 'https://foreign.example.test' },
				}),
			),
		).toBe(false);
	});
});
