import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyD1Migrations, env, SELF, type D1Migration } from 'cloudflare:test';
import { Lunar } from 'lunar-typescript';
import { onRequest as handleNotes } from '../../web/functions/api/v1/notes/[[id]]';
import { authorizeSession, createSession, SESSION_REFRESH_INTERVAL_MS, verifyCredentials } from '../src/auth';
import { handleCalDav } from '../src/caldav';
import type { Env } from '../src/env';
import { mapConcurrent, type CalendarEvent, type NoteSearchPage } from '@r2-webdav/shared-types';
import {
	calendarEventMetadata,
	calendarEventMetadataOverlaps,
	createIcs,
	isComplexCalendarEvent,
	parseIcs,
} from '../src/shared/ical';
import { bumpCalendarCtag, ensureStorage, invalidateStorageInitialization } from '../src/shared/storage';
import { onRequest as handleAi, readStreamedAnswer } from '../../web/functions/api/v1/ai';
import { handleWebDav } from '../src/webdav';
import { handleApi } from '../src/api';
import worker from '../src';

const basic = `Basic ${btoa('test-user:test-password')}`;

async function clearBucket(): Promise<void> {
	invalidateStorageInitialization(env.bucket);
	let cursor: string | undefined;
	do {
		const page = await env.bucket.list({ cursor });
		if (page.objects.length) await env.bucket.delete(page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

async function clearState(): Promise<void> {
	await clearBucket();
	try {
		await env.NOTES_DB.exec(
			'DELETE FROM r2_webdav_sessions; DELETE FROM r2_webdav_notes; DELETE FROM r2_webdav_note_folders; DELETE FROM r2_webdav_login_attempts;',
		);
	} catch {
		// The first login initializes the local D1 schema.
	}
	try {
		await env.NOTES_DB.exec('DELETE FROM r2_webdav_ai_rate_limits; DELETE FROM r2_webdav_metadata_leases;');
	} catch {
		// Security support tables are created lazily or by migrations.
	}
}

async function login(): Promise<string> {
	const response = await SELF.fetch('https://dav.example.com/api/v1/auth/login', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
		body: JSON.stringify({ username: 'test-user', password: 'test-password' }),
	});
	expect(response.status).toBe(200);
	expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
	const payload = await response.json<{ ok: true; data: { token: string } }>();
	return payload.data.token;
}

it('applies restrictive security headers to errors and preflights without enabling inline scripts', async () => {
	for (const path of ['/api/v1/missing', '/dav/missing', '/caldav/', '/missing']) {
		for (const method of ['GET', 'OPTIONS']) {
			const response = await SELF.fetch(`https://dav.example.com${path}`, { method });
			expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
			expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
			expect(response.headers.get('Content-Security-Policy')).not.toContain('unsafe-inline');
			expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000');
		}
	}
	const local = await SELF.fetch('http://localhost/api/v1/missing');
	expect(local.headers.has('Strict-Transport-Security')).toBe(false);
});

async function pagesNotes(token: string, path = '', init: RequestInit = {}): Promise<Response> {
	const id = path.split('?')[0].replace(/^\//, '');
	return handleNotes({
		request: new Request(`https://app.example.com/api/v1/notes${path}`, {
			...init,
			headers: { Authorization: `Bearer ${token}`, ...init.headers },
		}),
		env: { NOTES_DB: env.NOTES_DB },
		params: id ? { id } : {},
	} as Parameters<typeof handleNotes>[0]);
}

async function pagesAi(token: string, path: string, init: RequestInit = {}): Promise<Response> {
	return handleAi({
		request: new Request(`https://app.example.com/api/v1/ai${path}`, {
			...init,
			headers: { Authorization: `Bearer ${token}`, ...init.headers },
		}),
		env: { NOTES_DB: env.NOTES_DB, API_KEY: 'test-key' },
		params: {},
		waitUntil: () => undefined,
	} as unknown as Parameters<typeof handleAi>[0]);
}

beforeEach(clearState);

describe('authentication and file API', () => {
	it('uses conditional creates when cold isolates initialize storage concurrently', async () => {
		const storedKeys = new Set<string>();
		const createBucket = () =>
			({
				head: vi.fn(async () => null),
				put: vi.fn(async (key: string, _body: unknown, options?: R2PutOptions) => {
					expect(options?.onlyIf).toBeInstanceOf(Headers);
					expect((options?.onlyIf as Headers).get('If-None-Match')).toBe('*');
					if (storedKeys.has(key)) return null;
					storedKeys.add(key);
					return { key } as R2Object;
				}),
			}) as unknown as R2Bucket;
		const first = createBucket();
		const second = createBucket();

		await Promise.all([ensureStorage(first), ensureStorage(second)]);

		expect(storedKeys).toEqual(
			new Set([
				'fs/default',
				'caldav/default/calendars',
				'caldav/default/calendars/default',
				'caldav/default/calendars/default/.meta.json',
			]),
		);
		expect(first.put).toHaveBeenCalledTimes(4);
		expect(second.put).toHaveBeenCalledTimes(4);
	});

	it('applies the checked-in D1 migrations and enforces their folder depth trigger', async () => {
		const migrations = (env as typeof env & { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
		expect(migrations.map((migration) => migration.name)).toEqual([
			'0001_sessions_and_notes.sql',
			'0002_note_folders.sql',
			'0003_nested_note_folders.sql',
			'0004_note_ai_chats.sql',
			'0005_folder_sibling_names.sql',
			'0006_login_rate_limit.sql',
			'0007_note_folder_order.sql',
			'0008_security_indexes.sql',
			'0009_mcp_tokens.sql',
		]);
		await applyD1Migrations(env.NOTES_DB, migrations);

		const applied = await env.NOTES_DB.prepare('SELECT COUNT(*) AS total FROM d1_migrations').first<{
			total: number;
		}>();
		expect(applied?.total).toBe(migrations.length);
		const schema = await env.NOTES_DB.prepare(
			"SELECT name, type FROM sqlite_schema WHERE name IN ('r2_webdav_sessions', 'r2_webdav_notes', 'r2_webdav_note_folders', 'r2_webdav_login_attempts', 'r2_webdav_metadata_leases', 'r2_webdav_ai_rate_limits', 'r2_webdav_folder_parent_insert', 'r2_webdav_folder_parent_update') ORDER BY name",
		).all<{ name: string; type: string }>();
		expect(schema.results).toEqual([
			{ name: 'r2_webdav_ai_rate_limits', type: 'table' },
			{ name: 'r2_webdav_folder_parent_insert', type: 'trigger' },
			{ name: 'r2_webdav_folder_parent_update', type: 'trigger' },
			{ name: 'r2_webdav_login_attempts', type: 'table' },
			{ name: 'r2_webdav_metadata_leases', type: 'table' },
			{ name: 'r2_webdav_note_folders', type: 'table' },
			{ name: 'r2_webdav_notes', type: 'table' },
			{ name: 'r2_webdav_sessions', type: 'table' },
		]);
		// Workerd intentionally denies integrity_check, so validate the applied
		// catalog above and use the supported table-valued foreign-key checker.
		const foreignKeys = await env.NOTES_DB.prepare('SELECT * FROM pragma_foreign_key_check').all();
		expect(foreignKeys.results).toEqual([]);

		const now = '2026-01-01T00:00:00.000Z';
		const insertFolder = (index: number) =>
			env.NOTES_DB.prepare(
				'INSERT INTO r2_webdav_note_folders (id, user_id, name, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
			).bind(
				`migration-depth-${index}`,
				'default',
				`Migration depth ${index}`,
				index === 0 ? null : `migration-depth-${index - 1}`,
				now,
				now,
			);
		await env.NOTES_DB.batch(Array.from({ length: 100 }, (_, index) => insertFolder(index)));
		expect(
			await env.NOTES_DB.prepare('SELECT COUNT(*) AS total FROM r2_webdav_note_folders').first<{ total: number }>(),
		).toEqual({ total: 100 });
		await expect(insertFolder(100).run()).rejects.toThrow(/folder depth limit/i);
	});

	it('enforces the note-folder depth invariant for whole subtree moves', async () => {
		await login();
		const now = '2026-01-01T00:00:00.000Z';
		const chain = (prefix: string, length: number) =>
			Array.from({ length }, (_, index) =>
				env.NOTES_DB.prepare(
					'INSERT INTO r2_webdav_note_folders (id, user_id, name, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
				).bind(
					`${prefix}-${index}`,
					'default',
					`${prefix} ${index}`,
					index === 0 ? null : `${prefix}-${index - 1}`,
					now,
					now,
				),
			);
		await env.NOTES_DB.batch(chain('depth-a', 60));
		await env.NOTES_DB.batch(chain('depth-b', 41));

		await expect(
			env.NOTES_DB.prepare('UPDATE r2_webdav_note_folders SET parent_id = ? WHERE id = ? AND user_id = ?')
				.bind('depth-a-58', 'depth-b-0', 'default')
				.run(),
		).resolves.toBeDefined();
		await env.NOTES_DB.prepare('UPDATE r2_webdav_note_folders SET parent_id = NULL WHERE id = ? AND user_id = ?')
			.bind('depth-b-0', 'default')
			.run();
		await expect(
			env.NOTES_DB.prepare('UPDATE r2_webdav_note_folders SET parent_id = ? WHERE id = ? AND user_id = ?')
				.bind('depth-a-59', 'depth-b-0', 'default')
				.run(),
		).rejects.toThrow(/folder depth limit/i);
	});

	it('distinguishes unknown API paths from unsupported methods', async () => {
		const wrongMethod = await SELF.fetch('https://dav.example.com/api/v1/health', { method: 'POST' });
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('Allow')).toBe('GET');
		expect(await wrongMethod.json()).toMatchObject({ ok: false, error: { code: 'METHOD_NOT_ALLOWED' } });

		const token = await login();
		const unknown = await SELF.fetch('https://dav.example.com/api/v1/unknown', {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(unknown.status).toBe(404);
	});

	it('allows CORS preflight for every browser API mutation method', async () => {
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			const response = await SELF.fetch('https://dav.example.com/api/v1/notes/example', {
				method: 'OPTIONS',
				headers: {
					Origin: 'https://app.example.com',
					'Access-Control-Request-Method': method,
					'Access-Control-Request-Headers': 'authorization, content-type',
				},
			});
			expect(response.status).toBe(204);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
			expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
			expect(response.headers.get('Access-Control-Allow-Methods')?.split(/,\s*/)).toContain(method);
			const allowedHeaders = response.headers.get('Access-Control-Allow-Headers')?.toLowerCase() ?? '';
			for (const header of ['authorization', 'content-type', 'range', 'if-modified-since', 'if-unmodified-since']) {
				expect(allowedHeaders).toContain(header);
			}
			expect(response.headers.get('Access-Control-Expose-Headers')?.toLowerCase()).toContain('retry-after');
		}
	});

	it('best-effort cancels request bodies rejected before API or CalDAV parsing', async () => {
		const rejected = async (
			url: string,
			expectedStatus: number,
			dispatch: (request: Request) => Promise<Response>,
			headers: HeadersInit = {},
		) => {
			let cancelled = false;
			const body = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
					throw new Error('cleanup rejection must be ignored');
				},
			});
			const response = await dispatch(
				new Request(url, {
					method: 'POST',
					headers,
					body,
					duplex: 'half',
				} as RequestInit & { duplex: 'half' }),
			);
			expect(response.status).toBe(expectedStatus);
			expect(cancelled).toBe(true);
		};

		await rejected('https://dav.example.com/api/v1/unknown', 401, (request) => worker.fetch(request, env));
		await rejected('https://dav.example.com/api/v1/fs/mkdir', 403, (request) => worker.fetch(request, env), {
			Cookie: 'r2_session=invalid',
			Origin: 'https://evil.example',
		});
		await rejected('https://dav.example.com/caldav/default/calendars/default/item.ics', 405, (request) =>
			handleCalDav(request, env),
		);
		await rejected('https://dav.example.com/caldav/default/calendars/%00bad', 400, (request) =>
			handleCalDav(request, env),
		);
	});

	it('rejects cross-origin login before creating a session', async () => {
		const cases: Array<Record<string, string>> = [
			{ Origin: 'https://evil.example' },
			{ Origin: 'null' },
			{ 'Sec-Fetch-Site': 'cross-site' },
		];
		for (const headers of cases) {
			const response = await worker.fetch(
				new Request('https://dav.example.com/api/v1/auth/login', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', ...headers },
					body: JSON.stringify({ username: env.USERNAME, password: env.PASSWORD }),
				}),
				env,
			);
			expect(response.status).toBe(403);
			expect(response.headers.get('Set-Cookie')).toBeNull();
		}
	});

	it('protects DAV cookie writes while allowing trusted origins and native Basic clients', async () => {
		const session = await createSession(new Request('https://dav.example.com'), env);
		const cookie = `r2_session=${session.token}`;
		await env.bucket.put('fs/default/csrf.txt', 'original');
		for (const method of ['PUT', 'DELETE', 'MOVE', 'PROPPATCH']) {
			const response = await worker.fetch(
				new Request('https://dav.example.com/csrf.txt', {
					method,
					headers: { Cookie: cookie, Origin: 'https://evil.example', Destination: 'https://dav.example.com/moved.txt' },
				}),
				env,
			);
			expect(response.status).toBe(403);
		}
		const calendar = await worker.fetch(
			new Request('https://dav.example.com/caldav/default/calendars/default/event.ics', {
				method: 'PUT',
				headers: { Cookie: cookie, Origin: 'https://evil.example' },
				body: 'invalid calendar',
			}),
			env,
		);
		expect(calendar.status).toBe(403);
		expect(await (await env.bucket.get('fs/default/csrf.txt'))!.text()).toBe('original');
		const trusted = await worker.fetch(
			new Request('https://dav.example.com/trusted.txt', {
				method: 'PUT',
				headers: { Cookie: cookie, Origin: 'https://app.example.test' },
				body: 'trusted',
			}),
			{ ...env, CORS_ORIGIN: 'https://app.example.test' },
		);
		expect(trusted.status).toBe(201);
		const native = await worker.fetch(
			new Request('https://dav.example.com/native.txt', {
				method: 'PUT',
				headers: { Authorization: basic },
				body: 'native',
			}),
			env,
		);
		expect(native.status).toBe(201);
	});

	it('canonicalizes safe CORS origins and ignores unsafe deployment values', async () => {
		const customEnv: Env = {
			bucket: env.bucket,
			NOTES_DB: env.NOTES_DB,
			USERNAME: env.USERNAME,
			PASSWORD: env.PASSWORD,
			CORS_ORIGIN:
				'*, null, http://evil.example, https://good.example/path, https://user:pass@good.example, HTTPS://GOOD.EXAMPLE:443, http://localhost:5173/',
		};
		const preflight = (origin: string) =>
			worker.fetch(
				new Request('https://dav.example.com/api/v1/notes', {
					method: 'OPTIONS',
					headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
				}),
				customEnv,
			);
		expect((await preflight('https://good.example')).headers.get('Access-Control-Allow-Origin')).toBe(
			'https://good.example',
		);
		expect((await preflight('http://localhost:5173')).headers.get('Access-Control-Allow-Origin')).toBe(
			'http://localhost:5173',
		);
		expect((await preflight('http://evil.example')).headers.get('Access-Control-Allow-Origin')).toBeNull();
		expect((await preflight('null')).headers.get('Access-Control-Allow-Origin')).toBeNull();
	});

	it('issues a random session token and rejects invalid credentials', async () => {
		const bad = await SELF.fetch('https://dav.example.com/api/v1/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'test-user', password: 'wrong' }),
		});
		expect(bad.status).toBe(401);
		expect(await login()).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]+$/);
		expect(verifyCredentials('', '', { USERNAME: '', PASSWORD: '' } as Env)).toBe(false);
		expect(verifyCredentials('test-user', 'test-password', { USERNAME: '', PASSWORD: '' } as Env)).toBe(false);
		expect(verifyCredentials('test-user', 'test-password', env)).toBe(true);
		expect(verifyCredentials('wrong-user', 'test-password', env)).toBe(false);
		expect(verifyCredentials('test-user', 'wrong-password', env)).toBe(false);
	});

	it('rate-limits repeated login failures without storing the client address directly', async () => {
		let response: Response | undefined;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			response = await SELF.fetch('https://dav.example.com/api/v1/auth/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
				body: JSON.stringify({ username: 'test-user', password: 'wrong' }),
			});
		}
		expect(response?.status).toBe(429);
		expect(Number(response?.headers.get('Retry-After'))).toBeGreaterThan(0);
		const stored = await env.NOTES_DB.prepare('SELECT key_hash FROM r2_webdav_login_attempts').first<{
			key_hash: string;
		}>();
		expect(stored?.key_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(stored?.key_hash).not.toContain('203.0.113.7');
	});

	it('blocks even correct Basic credentials until the failure window expires, then clears failures', async () => {
		let response: Response | undefined;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			response = await SELF.fetch('https://dav.example.com/private.txt', {
				headers: {
					Authorization: `Basic ${btoa('test-user:wrong-password')}`,
					'CF-Connecting-IP': '198.51.100.17',
				},
			});
		}
		expect(response?.status).toBe(429);
		expect(Number(response?.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(response?.headers.get('WWW-Authenticate')).toContain('Basic');
		const blockedValid = await SELF.fetch('https://dav.example.com/', {
			headers: { Authorization: basic, 'CF-Connecting-IP': '198.51.100.17' },
		});
		expect(blockedValid.status).toBe(429);
		expect(Number(blockedValid.headers.get('Retry-After'))).toBeGreaterThan(0);

		await env.NOTES_DB.prepare('UPDATE r2_webdav_login_attempts SET blocked_until = ?')
			.bind('2000-01-01T00:00:00.000Z')
			.run();
		const validAfterWindow = await SELF.fetch('https://dav.example.com/', {
			headers: { Authorization: basic, 'CF-Connecting-IP': '198.51.100.17' },
		});
		expect(validAfterWindow.status).toBe(200);
		const remaining = await env.NOTES_DB.prepare('SELECT COUNT(*) AS total FROM r2_webdav_login_attempts').first<{
			total: number;
		}>();
		expect(remaining?.total).toBe(0);
	});

	it('bounds active device sessions and always retains the newly-created session', async () => {
		await login();
		const expiredId = (await createSession(new Request('https://dav.example.com/'), env)).id;
		await env.NOTES_DB.prepare('UPDATE r2_webdav_sessions SET expires_at = ? WHERE id = ?')
			.bind('2000-01-01T00:00:00.000Z', expiredId)
			.run();
		await createSession(new Request('https://dav.example.com/'), env);
		expect(
			await env.NOTES_DB.prepare('SELECT id FROM r2_webdav_sessions WHERE id = ?').bind(expiredId).first(),
		).toBeNull();
		let newestId = '';
		for (let index = 0; index < 102; index += 1) {
			newestId = (
				await createSession(
					new Request('https://dav.example.com/', { headers: { 'User-Agent': `test-${index}` } }),
					env,
				)
			).id;
		}
		const count = await env.NOTES_DB.prepare('SELECT COUNT(*) AS total FROM r2_webdav_sessions').first<{
			total: number;
		}>();
		expect(count?.total).toBe(100);
		expect(
			await env.NOTES_DB.prepare('SELECT id FROM r2_webdav_sessions WHERE id = ?').bind(newestId).first(),
		).not.toBeNull();
	});

	it('rejects cross-site cookie mutations while allowing bearer-token API clients', async () => {
		const loginResponse = await SELF.fetch('https://dav.example.com/api/v1/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'test-user', password: 'test-password' }),
		});
		const cookie = loginResponse.headers.get('Set-Cookie')!.split(';', 1)[0];
		const loginPayload = await loginResponse.json<{ ok: true; data: { token: string } }>();
		const rejected = await SELF.fetch('https://dav.example.com/api/v1/fs/mkdir', {
			method: 'POST',
			headers: {
				Authorization: basic,
				Cookie: cookie,
				'Content-Type': 'application/json',
				Origin: 'https://evil.example',
			},
			body: JSON.stringify({ path: 'blocked' }),
		});
		expect(rejected.status).toBe(403);
		expect(await env.bucket.head('fs/default/blocked')).toBeNull();
		const accepted = await SELF.fetch('https://dav.example.com/api/v1/fs/mkdir', {
			method: 'POST',
			headers: { Authorization: `Bearer ${loginPayload.data.token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: 'bearer-client' }),
		});
		expect(accepted.status).toBe(201);
	});

	it('creates, uploads, lists, moves and deletes through shared DAV behavior', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
		const mkdir = await SELF.fetch('https://dav.example.com/api/v1/fs/mkdir', {
			method: 'POST',
			headers,
			body: JSON.stringify({ path: 'docs' }),
		});
		expect(mkdir.status).toBe(201);
		const created = await env.bucket.head('fs/default/docs');
		expect(await mkdir.json()).toMatchObject({
			data: { etag: created?.httpEtag, modifiedAt: created?.uploaded.toUTCString() },
		});

		const upload = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=docs%2Fnote.txt', {
			method: 'PUT',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
			body: 'hello r2',
		});
		expect(upload.status).toBe(201);
		const uploadPayload = await upload.json<{ ok: true; data: { status: number; etag: string } }>();
		const uploadedObject = await env.bucket.head('fs/default/docs/note.txt');
		expect(uploadPayload.data).toMatchObject({ status: 201, etag: uploadedObject?.httpEtag });
		const staleUpload = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=docs%2Fnote.txt', {
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'text/plain',
				'If-Match': '"stale"',
			},
			body: 'lost update',
		});
		expect(staleUpload.status).toBe(412);
		expect(await env.bucket.get('fs/default/docs/note.txt').then((object) => object?.text())).toBe('hello r2');
		expect((await env.bucket.head('fs/default/docs/note.txt'))?.httpEtag).toBe(uploadPayload.data.etag);

		const listing = await SELF.fetch('https://dav.example.com/api/v1/fs?path=docs', { headers });
		const listingBody = await listing.json<{ ok: true; data: { entries: Array<{ name: string }> } }>();
		expect(listingBody.data.entries.map((entry) => entry.name)).toEqual(['note.txt']);

		const move = await SELF.fetch('https://dav.example.com/api/v1/fs/move', {
			method: 'POST',
			headers,
			body: JSON.stringify({ from: 'docs/note.txt', to: 'docs/renamed.txt' }),
		});
		expect(move.status).toBe(201);
		expect(await env.bucket.get('fs/default/docs/renamed.txt').then((object) => object?.text())).toBe('hello r2');

		const removed = await SELF.fetch('https://dav.example.com/api/v1/fs?path=docs%2Frenamed.txt', {
			method: 'DELETE',
			headers,
		});
		expect(removed.status).toBe(200);
		expect(await env.bucket.head('fs/default/docs/renamed.txt')).toBeNull();
	});

	it('requires an explicit boolean opt-in before an API move overwrites its destination', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
		await env.bucket.put('fs/default/source.txt', 'source');
		await env.bucket.put('fs/default/target.txt', 'target');
		const move = (overwrite?: unknown) =>
			SELF.fetch('https://dav.example.com/api/v1/fs/move', {
				method: 'POST',
				headers,
				body: JSON.stringify({
					from: 'source.txt',
					to: 'target.txt',
					...(overwrite === undefined ? {} : { overwrite }),
				}),
			});

		expect((await move()).status).toBe(412);
		expect(await env.bucket.get('fs/default/source.txt').then((object) => object?.text())).toBe('source');
		expect(await env.bucket.get('fs/default/target.txt').then((object) => object?.text())).toBe('target');
		expect((await move('yes')).status).toBe(400);
		expect(await env.bucket.get('fs/default/source.txt').then((object) => object?.text())).toBe('source');
		expect(await env.bucket.get('fs/default/target.txt').then((object) => object?.text())).toBe('target');

		const overwrite = await move(true);
		expect(overwrite.status).toBe(200);
		expect(await overwrite.json()).toMatchObject({ ok: true, data: { status: 204 } });
		expect(await env.bucket.head('fs/default/source.txt')).toBeNull();
		expect(await env.bucket.get('fs/default/target.txt').then((object) => object?.text())).toBe('source');
	});

	it('rejects API paths with trim aliases or control characters', async () => {
		const token = await login();
		for (const path of ['%20leading-space', 'trailing-space%20', 'control%00name', 'control%C2%80name']) {
			const response = await SELF.fetch(`https://dav.example.com/api/v1/fs?path=${path}`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(response.status).toBe(400);
		}
	});

	it('forces uploaded content to download in a sandbox and returns correct range metadata', async () => {
		const token = await login();
		const authorization = { Authorization: `Bearer ${token}` };
		const content = '<script>document.cookie</script>';
		await env.bucket.put('fs/default/page.html', content, {
			httpMetadata: { contentType: 'text/html', contentDisposition: 'inline' },
		});
		const response = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=page.html&download=1', {
			headers: { ...authorization, Range: 'bytes=0-7' },
		});
		expect(response.status).toBe(206);
		expect(response.headers.get('Content-Length')).toBe('8');
		expect(response.headers.get('Content-Disposition')).toContain('attachment');
		expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
		expect(response.headers.get('Cache-Control')).toContain('no-store');
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(response.headers.get('Last-Modified')).not.toBeNull();
		const suffix = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=page.html&download=1', {
			headers: { ...authorization, Range: 'bytes=-8' },
		});
		const contentSize = new TextEncoder().encode(content).byteLength;
		expect(suffix.status).toBe(206);
		expect(suffix.headers.get('Content-Length')).toBe('8');
		expect(suffix.headers.get('Content-Range')).toBe(`bytes ${contentSize - 8}-${contentSize - 1}/${contentSize}`);
		expect(await suffix.text()).toBe(content.slice(-8));
		const unchanged = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=page.html&download=1', {
			headers: { ...authorization, 'If-None-Match': response.headers.get('ETag')! },
		});
		expect(unchanged.status).toBe(304);
		expect(unchanged.headers.get('Cache-Control')).toContain('no-store');
	});

	it('revokes logout sessions and asks the browser to clear the API cache', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}` };
		const response = await SELF.fetch('https://dav.example.com/api/v1/auth/logout', {
			method: 'POST',
			headers,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
		expect(response.headers.get('Clear-Site-Data')).toBe('"cache"');
		expect(await SELF.fetch('https://dav.example.com/api/v1/fs', { headers }).then((result) => result.status)).toBe(
			401,
		);
	});

	it('reads bookmarkhub.json from the WebDAV root through the authenticated API', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}` };
		expect(
			await SELF.fetch('https://dav.example.com/api/v1/bookmarks', { headers }).then((response) => response.status),
		).toBe(404);

		const backup = {
			version: '1.0.3',
			uniqueId: 'backup-id',
			sha: 'abc123',
			nodes: [
				{
					id: 'root_____bar',
					title: 'Bookmarks',
					dateModified: 1784384631584,
					children: [{ id: 'link-1', title: '', dateModified: 1777102927053, url: 'https://example.com/' }],
				},
			],
		};
		await env.bucket.put('fs/default/bookmarkhub.json', JSON.stringify(backup), {
			httpMetadata: { contentType: 'application/json' },
		});
		const response = await SELF.fetch('https://dav.example.com/api/v1/bookmarks', { headers });
		expect(response.status).toBe(200);
		const body = await response.json<{ ok: true; data: typeof backup }>();
		expect(body.data).toEqual(backup);
	});

	it('tracks devices and revokes the selected access token', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}` };
		const devices = await SELF.fetch('https://dav.example.com/api/v1/auth/devices', { headers });
		const body = await devices.json<{
			ok: true;
			data: Array<{ id: string; current: boolean; expiresAt: string }>;
		}>();
		expect(body.data).toHaveLength(1);
		expect(body.data[0].current).toBe(true);
		expect(Date.parse(body.data[0].expiresAt)).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);

		const revoked = await SELF.fetch(`https://dav.example.com/api/v1/auth/devices/${body.data[0].id}`, {
			method: 'DELETE',
			headers,
		});
		expect(revoked.status).toBe(200);
		expect(revoked.headers.get('Set-Cookie')).toContain('Max-Age=0');
		expect(await SELF.fetch('https://dav.example.com/api/v1/fs', { headers }).then((response) => response.status)).toBe(
			401,
		);
	});

	it('throttles sliding-session writes while preserving cookie refreshes', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}` };
		const stale = new Date(Date.now() - SESSION_REFRESH_INTERVAL_MS - 1_000).toISOString();
		await env.NOTES_DB.prepare('UPDATE r2_webdav_sessions SET last_seen_at = ?').bind(stale).run();

		const refreshed = await SELF.fetch('https://dav.example.com/api/v1/fs', { headers });
		expect(refreshed.status).toBe(200);
		expect(refreshed.headers.get('Set-Cookie')).toContain('r2_session=');
		const firstTouch = await env.NOTES_DB.prepare('SELECT last_seen_at FROM r2_webdav_sessions').first<{
			last_seen_at: string;
		}>();
		expect(Date.parse(firstTouch!.last_seen_at)).toBeGreaterThan(Date.parse(stale));

		const cached = await SELF.fetch('https://dav.example.com/api/v1/fs', { headers });
		expect(cached.status).toBe(200);
		expect(cached.headers.get('Set-Cookie')).toBeNull();
		const secondTouch = await env.NOTES_DB.prepare('SELECT last_seen_at FROM r2_webdav_sessions').first<{
			last_seen_at: string;
		}>();
		expect(secondTouch?.last_seen_at).toBe(firstTouch?.last_seen_at);
	});

	it('bounds concurrent R2-style work and preserves result order', async () => {
		let active = 0;
		let peak = 0;
		const values = await mapConcurrent([1, 2, 3, 4, 5], 2, async (value) => {
			active += 1;
			peak = Math.max(peak, active);
			await Promise.resolve();
			active -= 1;
			return value * 2;
		});
		expect(values).toEqual([2, 4, 6, 8, 10]);
		expect(peak).toBe(2);
	});

	it('uses calendar object metadata to skip unrelated event bodies', () => {
		const metadata = calendarEventMetadata({
			uid: 'event-1',
			title: 'Planning',
			start: '2026-08-20T09:00:00.000Z',
			end: '2026-08-20T10:00:00.000Z',
			calendarId: 'default',
			allDay: false,
		});
		expect(
			calendarEventMetadataOverlaps(
				metadata,
				Date.parse('2026-08-20T08:00:00.000Z'),
				Date.parse('2026-08-20T11:00:00.000Z'),
			),
		).toBe(true);
		expect(
			calendarEventMetadataOverlaps(
				metadata,
				Date.parse('2026-08-21T08:00:00.000Z'),
				Date.parse('2026-08-21T11:00:00.000Z'),
			),
		).toBe(false);
		expect(calendarEventMetadataOverlaps(undefined, 0, Date.now())).toBeNull();
	});

	it('leaves Notes CRUD to Pages Functions', async () => {
		const token = await login();
		const response = await SELF.fetch('https://dav.example.com/api/v1/notes', {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(response.status).toBe(404);
	});

	it('reports supported methods for Pages Notes routes', async () => {
		const token = await login();
		const response = await pagesNotes(token, '', { method: 'PUT' });
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('GET, POST');
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'METHOD_NOT_ALLOWED' } });
	});

	it('searches note titles and content with bounded previews across active and archived pages', async () => {
		const token = await login();
		const date = '2026-01-01T00:00:00.000Z';
		const insert = env.NOTES_DB.prepare(
			'INSERT INTO r2_webdav_notes (id,user_id,title,content,is_pinned,is_archived,created_at,updated_at,accessed_at) VALUES (?,?,?,?,?,?,?,?,?)',
		);
		const prefix = '文档'.repeat(500);
		await env.NOTES_DB.batch(
			Array.from({ length: 44 }, (_, i) =>
				insert.bind(
					crypto.randomUUID(),
					i === 43 ? 'another-workspace' : 'default',
					i === 0 ? 'Plan %_' : 'Document ' + i,
					i === 42 ? 'Planning' : i === 0 ? 'First page' : prefix + '项目 plan %_' + 'x'.repeat(600),
					i === 0 ? 1 : 0,
					i === 41 ? 1 : 0,
					date,
					date,
					date,
				),
			),
		);
		const search = async (query: string, page = 1) =>
			pagesNotes(token, '/search', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ query, page }),
			});
		const read = async (query: string, page = 1) => {
			const response = await search(query, page);
			expect(response.status).toBe(200);
			expect(response.headers.get('Cache-Control')).toContain('no-store');
			return (await response.json<{ data: NoteSearchPage }>()).data;
		};
		const first = await read('PLAN %_');
		const second = await read('PLAN %_', 2);
		expect(first).toMatchObject({ total: 42, page: 1, pageSize: 40, hasMore: true });
		expect(first.items[0]).toMatchObject({ title: 'Plan %_', excerpt: 'First page', pinned: true });
		expect(first.items[1].excerpt).toContain('项目 plan %_');
		expect(first.items[1].excerpt.length).toBeLessThanOrEqual(240);
		expect(first.items[1]).not.toHaveProperty('content');
		expect(second).toMatchObject({ total: 42, page: 2, hasMore: false });
		expect(second.items.at(-1)).toMatchObject({ archived: true, title: 'Document 41' });
		expect(new Set([...first.items, ...second.items].map((x) => x.id)).size).toBe(42);
		expect(await read('项目', 3)).toMatchObject({ items: [], total: 41, hasMore: false });
		expect(await read('missing')).toMatchObject({ items: [], total: 0 });
		expect((await search('  ')).status).toBe(400);
		expect((await search('a'.repeat(201))).status).toBe(400);
		expect((await search('plan', 0)).status).toBe(400);
		expect((await search('plan', 1000000)).status).toBe(400);
		expect((await pagesNotes(token, '/search')).status).toBe(405);
	});

	it('shares Worker sessions with the Pages Notes function', async () => {
		const token = await login();
		const createdResponse = await pagesNotes(token, '', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: '', content: '' }),
		});
		expect(createdResponse.status).toBe(201);
		const created = await createdResponse.json<{
			ok: true;
			data: { id: string; title: string; updatedAt: string };
		}>();
		expect(created.data.title).toBe('Untitled note');

		const page = await pagesNotes(token).then((response) =>
			response.json<{ ok: true; data: { items: Array<{ id: string }>; total: number } }>(),
		);
		expect(page.data.total).toBe(1);
		expect(page.data.items[0].id).toBe(created.data.id);

		const archived = await pagesNotes(token, `/${created.data.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ archived: true, expectedUpdatedAt: created.data.updatedAt }),
		});
		expect(archived.status).toBe(200);
		const archivedNote = await archived.clone().json<{ ok: true; data: { updatedAt: string } }>();
		const archivedPage = await pagesNotes(token, '?archived=1').then((response) =>
			response.json<{ ok: true; data: { items: Array<{ id: string }> } }>(),
		);
		expect(archivedPage.data.items.map((note) => note.id)).toEqual([created.data.id]);

		expect(
			(
				await pagesNotes(token, `/${created.data.id}`, {
					method: 'DELETE',
					headers: { 'If-Match': `"${archivedNote.data.updatedAt}"` },
				})
			).status,
		).toBe(200);
	});

	it('rejects malformed and oversized note mutations with client errors', async () => {
		const token = await login();
		const invalidType = await pagesNotes(token, '', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 42 }),
		});
		expect(invalidType.status).toBe(400);
		const invalidId = await pagesNotes(token, '', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: '------------------------------------', title: 'Invalid' }),
		});
		expect(invalidId.status).toBe(400);
		const oversized = await pagesNotes(token, '', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Large', content: 'x'.repeat(2 * 1024 * 1024) }),
		});
		expect(oversized.status).toBe(413);
	});

	it('persists note folders and moves notes between folders', async () => {
		const token = await login();
		const headers = { 'Content-Type': 'application/json' };
		const createdFolder = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Food' }),
		});
		expect(createdFolder.status).toBe(201);
		const folder = await createdFolder.json<{ ok: true; data: { id: string; updatedAt: string } }>();
		const createdChild = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Recipes', parentId: folder.data.id }),
		});
		expect(createdChild.status).toBe(201);
		const child = await createdChild.json<{ ok: true; data: { id: string; parentId: string | null } }>();
		expect(child.data.parentId).toBe(folder.data.id);
		const listedFolders = await pagesNotes(token, '/folders').then((response) =>
			response.json<{ ok: true; data: Array<{ id: string; parentId: string | null }> }>(),
		);
		expect(listedFolders.data.find((item) => item.id === child.data.id)?.parentId).toBe(folder.data.id);
		const cyclicMove = await pagesNotes(token, `/folders/${folder.data.id}`, {
			method: 'PATCH',
			headers,
			body: JSON.stringify({ parentId: child.data.id, expectedUpdatedAt: folder.data.updatedAt }),
		});
		expect(cyclicMove.status).toBe(400);
		const createdNote = await pagesNotes(token, '', {
			method: 'POST',
			headers,
			body: JSON.stringify({ title: 'Recipes', folderId: child.data.id }),
		});
		expect(createdNote.status).toBe(201);
		const listed = await pagesNotes(token, `?folder=${child.data.id}`);
		expect((await listed.json<{ ok: true; data: { total: number } }>()).data.total).toBe(1);
		const noteToMove = await createdNote.clone().json<{ ok: true; data: { id: string; updatedAt: string } }>();
		const moved = await pagesNotes(token, `/${noteToMove.data.id}`, {
			method: 'PATCH',
			headers,
			body: JSON.stringify({ folderId: null, expectedUpdatedAt: noteToMove.data.updatedAt }),
		});
		expect(moved.status).toBe(200);
		expect(
			(
				await pagesNotes(token, '?folder=root').then((response) =>
					response.json<{ ok: true; data: { total: number } }>(),
				)
			).data.total,
		).toBe(1);
	});

	it('allows the same folder name under different parents but not among siblings', async () => {
		const token = await login();
		const headers = { 'Content-Type': 'application/json' };
		const parentResponse = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Parent' }),
		});
		const parent = await parentResponse.json<{ ok: true; data: { id: string; updatedAt: string } }>();
		expect(
			await pagesNotes(token, '/folders', {
				method: 'POST',
				headers,
				body: JSON.stringify({ name: 'Shared' }),
			}).then((response) => response.status),
		).toBe(201);
		expect(
			await pagesNotes(token, '/folders', {
				method: 'POST',
				headers,
				body: JSON.stringify({ name: 'Shared', parentId: parent.data.id }),
			}).then((response) => response.status),
		).toBe(201);
		expect(
			await pagesNotes(token, '/folders', {
				method: 'POST',
				headers,
				body: JSON.stringify({ name: ' shared ' }),
			}).then((response) => response.status),
		).toBe(409);
		expect(
			await pagesNotes(token, `/folders/${parent.data.id}`, {
				method: 'DELETE',
				headers: { 'If-Match': `"${parent.data.updatedAt}"` },
			}).then((response) => response.status),
		).toBe(409);
	});

	it('lists meta-only indexes, reads a note body, and reparents notes when dissolving a folder', async () => {
		const token = await login();
		const headers = { 'Content-Type': 'application/json' };
		const folderRes = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Art' }),
		});
		expect(folderRes.status).toBe(201);
		const folder = await folderRes.json<{ ok: true; data: { id: string; updatedAt: string } }>();
		const created = await pagesNotes(token, '', {
			method: 'POST',
			headers,
			body: JSON.stringify({
				title: 'Caravaggio',
				content: 'Dramatic light and shadow.',
				folderId: folder.data.id,
			}),
		});
		expect(created.status).toBe(201);
		const note = await created.json<{ ok: true; data: { id: string } }>();

		const meta = await pagesNotes(token, `?folder=${folder.data.id}&content=0&limit=50`).then((response) =>
			response.json<{ ok: true; data: { items: Array<{ id: string; content: string }> } }>(),
		);
		expect(meta.data.items).toHaveLength(1);
		expect(meta.data.items[0].id).toBe(note.data.id);
		expect(meta.data.items[0].content).toBe('');

		const full = await pagesNotes(token, `/${note.data.id}`).then((response) =>
			response.json<{ ok: true; data: { content: string; folderId: string | null } }>(),
		);
		expect(full.data.content).toBe('Dramatic light and shadow.');

		expect(
			(
				await pagesNotes(token, `/folders/${folder.data.id}`, {
					method: 'DELETE',
					headers: { 'If-Match': `"${folder.data.updatedAt}"` },
				})
			).status,
		).toBe(200);
		const root = await pagesNotes(token, '?folder=root&content=0').then((response) =>
			response.json<{ ok: true; data: { items: Array<{ id: string; folderId: string | null }> } }>(),
		);
		expect(root.data.items.some((item) => item.id === note.data.id && item.folderId === null)).toBe(true);
		const after = await pagesNotes(token, `/${note.data.id}`).then((response) =>
			response.json<{ ok: true; data: { content: string; folderId: string | null } }>(),
		);
		expect(after.data.folderId).toBeNull();
		expect(after.data.content).toBe('Dramatic light and shadow.');
	});

	it('versions every child moved by a folder deletion and rejects stale child writes', async () => {
		const token = await login();
		const headers = { 'Content-Type': 'application/json' };
		const parent = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Delete parent' }),
		}).then((response) => response.json<{ ok: true; data: { id: string; updatedAt: string } }>());
		const child = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers,
			body: JSON.stringify({ name: 'Moved child', parentId: parent.data.id }),
		}).then((response) => response.json<{ ok: true; data: { id: string; updatedAt: string } }>());
		const childNote = await pagesNotes(token, '', {
			method: 'POST',
			headers,
			body: JSON.stringify({ title: 'Moved note', folderId: parent.data.id }),
		}).then((response) => response.json<{ ok: true; data: { id: string; updatedAt: string } }>());
		const removed = await pagesNotes(token, `/folders/${parent.data.id}`, {
			method: 'DELETE',
			headers: { 'If-Match': `"${parent.data.updatedAt}"` },
		});
		expect(removed.status).toBe(200);
		const staleNote = await pagesNotes(token, `/${childNote.data.id}`, {
			method: 'PATCH',
			headers,
			body: JSON.stringify({ title: 'Stale overwrite', expectedUpdatedAt: childNote.data.updatedAt }),
		});
		expect(staleNote.status).toBe(409);
		const staleChild = await pagesNotes(token, `/folders/${child.data.id}`, {
			method: 'PATCH',
			headers,
			body: JSON.stringify({ name: 'Stale rename', expectedUpdatedAt: child.data.updatedAt }),
		});
		expect(staleChild.status).toBe(409);
		const currentNote = await pagesNotes(token, `/${childNote.data.id}`).then((response) =>
			response.json<{ ok: true; data: { folderId: string | null; updatedAt: string } }>(),
		);
		expect(currentNote.data.folderId).toBeNull();
		expect(Date.parse(currentNote.data.updatedAt)).toBeGreaterThan(Date.parse(childNote.data.updatedAt));
		const currentFolders = await pagesNotes(token, '/folders').then((response) =>
			response.json<{ ok: true; data: Array<{ id: string; parentId: string | null; updatedAt: string }> }>(),
		);
		const currentChild = currentFolders.data.find((folder) => folder.id === child.data.id)!;
		expect(currentChild.parentId).toBeNull();
		expect(Date.parse(currentChild.updatedAt)).toBeGreaterThan(Date.parse(child.data.updatedAt));
	});

	it('rejects pathological note offsets before issuing an expensive OFFSET scan', async () => {
		const token = await login();
		const response = await pagesNotes(token, '?page=1000000&limit=50&content=0');
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
	});

	it('uses an id tiebreaker so equal-timestamp OFFSET pages do not duplicate or omit notes', async () => {
		const token = await login();
		const folderResponse = await pagesNotes(token, '/folders', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Stable pagination' }),
		});
		const folderId = (await folderResponse.json<{ ok: true; data: { id: string } }>()).data.id;
		const ids = Array.from(
			{ length: 6 },
			(_, index) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
		);
		for (let index = 0; index < 6; index += 1) {
			expect(
				await pagesNotes(token, '', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ id: ids[index], title: `Same timestamp ${index}`, folderId }),
				}).then((response) => response.status),
			).toBe(201);
		}
		await env.NOTES_DB.prepare('UPDATE r2_webdav_notes SET updated_at = ?, is_pinned = 0')
			.bind('2026-01-01T00:00:00.000Z')
			.run();
		const listed: string[] = [];
		for (let page = 1; page <= 3; page += 1) {
			const payload = await pagesNotes(token, `?page=${page}&limit=2&content=0&folder=${folderId}`).then((response) =>
				response.json<{ ok: true; data: { items: Array<{ id: string }> } }>(),
			);
			listed.push(...payload.data.items.map((item) => item.id));
		}
		expect(listed).toEqual([...ids].sort().reverse());
		expect(new Set(listed).size).toBe(6);
	});

	it('prevents concurrent folder moves from creating a cycle', async () => {
		const token = await login();
		const create = async (name: string) =>
			pagesNotes(token, '/folders', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name }),
			}).then((response) => response.json<{ ok: true; data: { id: string; updatedAt: string } }>());
		const [left, right] = await Promise.all([create('Left'), create('Right')]);
		const moved = await Promise.all([
			pagesNotes(token, `/folders/${left.data.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ parentId: right.data.id, expectedUpdatedAt: left.data.updatedAt }),
			}),
			pagesNotes(token, `/folders/${right.data.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ parentId: left.data.id, expectedUpdatedAt: right.data.updatedAt }),
			}),
		]);
		expect(moved.map((response) => response.status).sort()).toEqual([200, 409]);
	});
});

describe('AI history safety', () => {
	it('keeps response contracts separate from user content and limits selection and calendar context', async () => {
		const token = await login();
		const captured: Array<{ role: string; content: string }[]> = [];
		const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			captured.push(JSON.parse(String(init?.body)).messages);
			return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
		});
		try {
			for (const action of ['summarize', 'polish', 'rewrite', 'generate', 'calendar']) {
				const response = await pagesAi(token, '', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						model: 'test-model',
						action,
						text: 'USER_PAYLOAD',
						context: 'CONTEXT_PAYLOAD',
						instruction: 'USER_INSTRUCTION',
					}),
				});
				expect(response.status).toBe(200);
				await response.text();
				const [system, user] = captured.at(-1)!;
				expect(system.role).toBe('system');
				expect(system.content).not.toMatch(/PAYLOAD|USER_INSTRUCTION/);
				expect(user.role).toBe('user');
				expect(user.content).toContain('USER_PAYLOAD');
				if (action === 'calendar') {
					expect(system.content).toContain('empty operations array');
					expect(user.content).toContain('Calendar context:\nCONTEXT_PAYLOAD');
				} else if (action === 'generate') expect(user.content).toContain('Note background:\nCONTEXT_PAYLOAD');
				else expect(user.content).not.toContain('CONTEXT_PAYLOAD');
			}
		} finally {
			upstream.mockRestore();
		}
	});

	it('preserves concurrent whole-column chat updates with compare-and-swap retries', async () => {
		const token = await login();
		const created = await pagesNotes(token, '', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Concurrent chats' }),
		});
		const noteId = (await created.json<{ ok: true; data: { id: string } }>()).data.id;
		const ids = Array.from({ length: 8 }, () => crypto.randomUUID());
		const responses = await Promise.all(
			ids.map((id, index) =>
				pagesAi(token, `?resource=chats&noteId=${noteId}&chatId=${id}`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						chat: {
							id,
							title: `Chat ${index}`,
							createdAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
							contextKey: '',
							contextLabel: '',
							messages: [],
						},
					}),
				}),
			),
		);
		expect(responses.every((response) => response.status === 200)).toBe(true);
		const listed = await pagesAi(token, `?resource=chats&noteId=${noteId}`);
		const payload = await listed.json<{ ok: true; data: { chats: Array<{ id: string }> } }>();
		expect(new Set(payload.data.chats.map((chat) => chat.id))).toEqual(new Set(ids));
	});

	it('archives CRLF and cross-chunk SSE frames without quadratic answer growth', async () => {
		const source = [
			'data: {"choices":[{"delta":{"content":"hello "}}]}\r',
			'\n\r\ndata: {"choices":[{"delta":{"content":"world"}}]}\r\n\r',
			'\ndata: [DONE]\r\n\r\n',
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of source) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('hello world');
	});

	it('archives Unicode scalars split across SSE delta frames without surrogate loss', async () => {
		const frames = [
			`data: ${JSON.stringify({ choices: [{ delta: { content: '\uD83D' } }] })}\r\r`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: '' } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: '\uDE00' } }] })}\r\n\r\ndata: [DONE]\r\n\r\n`,
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
				controller.close();
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('😀');
	});

	it('atomically bounds concurrent paid AI generations per user', async () => {
		const token = await login();
		const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(
			async () =>
				new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
					status: 200,
					headers: { 'Content-Type': 'text/event-stream' },
				}),
		);
		try {
			const responses = await Promise.all(
				Array.from({ length: 24 }, () =>
					pagesAi(token, '', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ model: 'test-model', action: 'generate', text: 'bounded request' }),
					}),
				),
			);
			expect(responses.filter((response) => response.status === 200)).toHaveLength(20);
			const limited = responses.filter((response) => response.status === 429);
			expect(limited).toHaveLength(4);
			expect(limited.every((response) => Number(response.headers.get('Retry-After')) > 0)).toBe(true);
			expect(upstream).toHaveBeenCalledTimes(20);
			await Promise.all(responses.map((response) => response.body?.cancel().catch(() => undefined)));
		} finally {
			upstream.mockRestore();
		}
	});
});

describe('DAV protocols', () => {
	it('uses only metadata for ordinary HEAD and preserves conditional and range reads', async () => {
		await ensureStorage(env.bucket);
		const object = await env.bucket.put('fs/default/example.txt', 'hello', {
			httpMetadata: { contentType: 'text/plain' },
		});
		const get = vi.fn(env.bucket.get.bind(env.bucket));
		const list = vi.fn(env.bucket.list.bind(env.bucket));
		const bucket = { head: env.bucket.head.bind(env.bucket), get, list } as unknown as R2Bucket;
		const head = (path: string, headers?: HeadersInit) =>
			handleWebDav(new Request('https://dav.example.com/' + path, { method: 'HEAD', headers }), bucket);
		const file = await head('example.txt');
		expect(file.status).toBe(200);
		expect(file.body).toBeNull();
		expect(file.headers.get('ETag')).toBe(object.httpEtag);
		expect(file.headers.get('Content-Length')).toBe('5');
		expect(file.headers.get('Content-Type')).toBe('text/plain');
		expect((await head('')).status).toBe(200);
		expect((await head('missing')).status).toBe(404);
		expect((await head('example.txt/')).status).toBe(404);
		expect(get).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect((await head('example.txt', { 'If-None-Match': object.httpEtag })).status).toBe(304);
		const range = await head('example.txt', { Range: 'bytes=1-2' });
		expect(range.status).toBe(206);
		expect(range.headers.get('Content-Range')).toBe('bytes 1-2/5');
		expect(range.body).toBeNull();
	});

	it('computes DAV properties once per resource in a selective PROPFIND', async () => {
		const object = await env.bucket.put('fs/default/probe.txt', 'abc');
		if (!object) throw new Error('Missing test object');
		const uploaded = new Date(object.uploaded);
		const format = vi.spyOn(uploaded, 'toUTCString');
		const bucket = {
			head: async () => ({ key: object.key, size: object.size, etag: object.etag, uploaded }),
		} as unknown as R2Bucket;
		const response = await handleWebDav(
			new Request('https://dav.example.com/probe.txt', {
				method: 'PROPFIND',
				headers: { Depth: '0' },
				body: '<propfind xmlns="DAV:"><prop><getcontentlength/><getetag/><creationdate/><getlastmodified/><unknown/></prop></propfind>',
			}),
			bucket,
		);
		expect(response.status).toBe(207);
		const xml = await response.text();
		expect(xml).toContain('HTTP/1.1 404 Not Found');
		expect(xml).toContain('<getcontentlength>3</getcontentlength>');
		expect(format).toHaveBeenCalledTimes(1);
	});
	it('best-effort cancels an unconsumed PUT body when the mutation lease is unavailable', async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
				throw new Error('cancel failed');
			},
		});
		const response = await handleWebDav(
			new Request('https://dav.example.com/unavailable.txt', {
				method: 'PUT',
				body,
				duplex: 'half',
			} as RequestInit & { duplex: 'half' }),
			env.bucket,
		);
		expect(response.status).toBe(503);
		expect(cancelled).toBe(true);

		let invalidCancelled = false;
		const invalidBody = new ReadableStream<Uint8Array>({
			cancel() {
				invalidCancelled = true;
			},
		});
		const invalid = await handleWebDav(
			new Request('https://dav.example.com/control%01name.txt', {
				method: 'LOCK',
				body: invalidBody,
				duplex: 'half',
			} as RequestInit & { duplex: 'half' }),
			env.bucket,
			env.NOTES_DB,
		);
		expect(invalid.status).toBe(400);
		expect(invalidCancelled).toBe(true);

		const malformedLength = await handleWebDav(
			new Request('https://dav.example.com/malformed-length.txt', {
				method: 'PUT',
				headers: { 'Content-Length': '1e3' },
				body: new Uint8Array(),
				duplex: 'half',
			} as RequestInit & { duplex: 'half' }),
			env.bucket,
			env.NOTES_DB,
		);
		expect(malformedLength.status).toBe(400);
	});

	it('classifies malformed UTF-8 DAV XML as a bad request instead of an oversized payload', async () => {
		const response = await handleWebDav(
			new Request('https://dav.example.com/', {
				method: 'PROPFIND',
				body: new Uint8Array([0xc3, 0x28]),
			} as RequestInit),
			env.bucket,
			env.NOTES_DB,
		);
		expect(response.status).toBe(400);
	});

	it('allows unrelated top-level writes while serializing one subtree', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		await env.bucket.put('fs/default/alpha', new Uint8Array(), {
			customMetadata: { resourcetype: '<collection />' },
		});
		await env.bucket.put('fs/default/alpha/existing.txt', 'keep');
		let releaseUpload!: () => void;
		let markStarted!: () => void;
		const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
		const uploadStarted = new Promise<void>((resolve) => (markStarted = resolve));
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'put') {
					return async (key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) => {
						if (key === 'fs/default/alpha/slow.txt') {
							markStarted();
							await uploadGate;
						}
						return target.put(key, value, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const slow = handleWebDav(
			new Request('https://dav.example.com/alpha/slow.txt', { method: 'PUT', body: 'slow' }),
			bucket,
			env.NOTES_DB,
		);
		await uploadStarted;
		const unrelated = await handleWebDav(
			new Request('https://dav.example.com/beta.txt', { method: 'PUT', body: 'fast' }),
			bucket,
			env.NOTES_DB,
		);
		expect(unrelated.status).toBe(201);
		const sameSubtree = await handleWebDav(
			new Request('https://dav.example.com/alpha/existing.txt', { method: 'DELETE' }),
			bucket,
			env.NOTES_DB,
		);
		expect(sameSubtree.status).toBe(503);
		expect(await env.bucket.get('fs/default/alpha/existing.txt').then((item) => item?.text())).toBe('keep');
		releaseUpload();
		expect((await slow).status).toBe(201);
	});

	it('detects lease-token loss and prevents a paused PUT from replacing a winner', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		let releaseUpload!: () => void;
		let markStarted!: () => void;
		const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
		const uploadStarted = new Promise<void>((resolve) => (markStarted = resolve));
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'put') {
					return async (key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) => {
						if (key === 'fs/default/lease-loss.txt') {
							markStarted();
							await uploadGate;
						}
						return target.put(key, value, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const paused = handleWebDav(
			new Request('https://dav.example.com/lease-loss.txt', { method: 'PUT', body: 'late writer' }),
			bucket,
			env.NOTES_DB,
		);
		await uploadStarted;
		await env.NOTES_DB.prepare('UPDATE r2_webdav_metadata_leases SET lease_token = ? WHERE resource_key = ?')
			.bind('replacement-token', 'webdav:domain:lease-loss.txt')
			.run();
		await env.bucket.put('fs/default/lease-loss.txt', 'winner');
		releaseUpload();
		expect((await paused).status).toBe(503);
		expect(await env.bucket.get('fs/default/lease-loss.txt').then((item) => item?.text())).toBe('winner');
	});

	it('uses an internal CalDAV PUT validator when a paused writer loses its lease', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		const key = 'caldav/default/calendars/default/lease-loss.ics';
		const event = (title: string): CalendarEvent => ({
			uid: 'caldav-lease-loss',
			title,
			start: '2026-08-29T12:00:00.000Z',
			end: '2026-08-29T13:00:00.000Z',
			allDay: false,
			calendarId: 'default',
			kind: 'event',
			calendarSystem: 'solar',
		});
		await env.bucket.put(key, createIcs(event('old')));
		let releaseUpload!: () => void;
		let markStarted!: () => void;
		const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
		const uploadStarted = new Promise<void>((resolve) => (markStarted = resolve));
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'put') {
					return async (putKey: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) => {
						if (putKey === key) {
							markStarted();
							await uploadGate;
						}
						return target.put(putKey, value, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const paused = handleCalDav(
			new Request('https://dav.example.com/caldav/default/calendars/default/lease-loss.ics', {
				method: 'PUT',
				body: createIcs(event('late writer')),
			}),
			{ ...env, bucket },
		);
		await uploadStarted;
		await env.NOTES_DB.prepare('UPDATE r2_webdav_metadata_leases SET lease_token = ? WHERE resource_key = ?')
			.bind('replacement-token', `caldav:${key}`)
			.run();
		const winner = createIcs(event('winner'));
		await env.bucket.put(key, winner);
		releaseUpload();
		expect((await paused).status).toBe(503);
		expect(await env.bucket.get(key).then((item) => item?.text())).toBe(winner);
	});

	it('rejects ambiguous encoded paths and XML entity declarations', async () => {
		const encodedPath = await SELF.fetch('https://dav.example.com/safe%2Fescape.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'blocked',
		});
		expect(encodedPath.status).toBe(400);
		const controlPath = await SELF.fetch('https://dav.example.com/control%01name.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'blocked',
		});
		expect(controlPath.status).toBe(400);
		for (const ambiguousPath of ['//double-leading.txt', '/double-trailing//']) {
			const response = await SELF.fetch(`https://dav.example.com${ambiguousPath}`, {
				method: 'PUT',
				headers: { Authorization: basic },
				body: 'blocked',
			});
			expect(response.status).toBe(400);
		}
		const xml = await SELF.fetch('https://dav.example.com/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '0', 'Content-Type': 'application/xml' },
			body: '<!DOCTYPE x [<!ENTITY e "boom">]><propfind xmlns="DAV:"><allprop/></propfind>',
		});
		expect(xml.status).toBe(400);
		const excessiveProperties = Array.from({ length: 101 }, (_, index) => `<x:p${index}/>`).join('');
		const oversizedPropfind = await SELF.fetch('https://dav.example.com/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '0', 'Content-Type': 'application/xml' },
			body: `<d:propfind xmlns:d="DAV:" xmlns:x="urn:test"><d:prop>${excessiveProperties}</d:prop></d:propfind>`,
		});
		expect(oversizedPropfind.status).toBe(400);
		const wrongNamespaceControl = await SELF.fetch('https://dav.example.com/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '0', 'Content-Type': 'application/xml' },
			body: '<d:propfind xmlns:d="DAV:" xmlns:x="urn:other"><x:prop><d:getetag/></x:prop></d:propfind>',
		});
		expect(wrongNamespaceControl.status).toBe(400);
	});

	it('protects the root collection and honors conditional mutations', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		const rootLock = await SELF.fetch('https://dav.example.com/', {
			method: 'LOCK',
			headers: { Authorization: basic, 'Content-Type': 'application/xml' },
			body: '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>',
		});
		expect(rootLock.status).toBe(403);
		const rootDelete = await SELF.fetch('https://dav.example.com/', {
			method: 'DELETE',
			headers: { Authorization: basic },
		});
		expect(rootDelete.status).toBe(403);
		await SELF.fetch('https://dav.example.com/conditional.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'original',
		});
		const stalePut = await SELF.fetch('https://dav.example.com/conditional.txt', {
			method: 'PUT',
			headers: { Authorization: basic, 'If-Match': '"stale"' },
			body: 'replacement',
		});
		expect(stalePut.status).toBe(412);
		const staleDelete = await SELF.fetch('https://dav.example.com/conditional.txt', {
			method: 'DELETE',
			headers: { Authorization: basic, 'If-Match': '"stale"' },
		});
		expect(staleDelete.status).toBe(412);
		expect(await env.bucket.get('fs/default/conditional.txt').then((object) => object?.text())).toBe('original');
	});

	it('conditionally reads every listed source and cleans a partial collection copy', async () => {
		await SELF.fetch('https://dav.example.com/snapshot/', { method: 'MKCOL', headers: { Authorization: basic } });
		await SELF.fetch('https://dav.example.com/snapshot/child.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'listed version',
		});
		let changedAfterList = false;
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'get') {
					return async (key: string, options?: R2GetOptions) => {
						if (key.endsWith('/snapshot/child.txt') && options?.onlyIf && !changedAfterList) {
							changedAfterList = true;
							await target.put(key, 'changed after listing');
						}
						return target.get(key, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const copied = await handleWebDav(
			new Request('https://dav.example.com/snapshot/', {
				method: 'COPY',
				headers: { Destination: '/snapshot-copy/' },
			}),
			bucket,
			env.NOTES_DB,
		);
		expect(changedAfterList).toBe(true);
		expect(copied.status).toBe(409);
		expect(await env.bucket.head('fs/default/snapshot-copy')).toBeNull();
		expect(await env.bucket.head('fs/default/snapshot-copy/child.txt')).toBeNull();
		expect(await env.bucket.get('fs/default/snapshot/child.txt').then((object) => object?.text())).toBe(
			'changed after listing',
		);
	});

	it('preserves an existing file destination when an overwrite source changes', async () => {
		await SELF.fetch('https://dav.example.com/overwrite-source.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'listed source',
		});
		await SELF.fetch('https://dav.example.com/overwrite-destination.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'preserve destination',
		});
		let changedAfterHead = false;
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'get') {
					return async (key: string, options?: R2GetOptions) => {
						if (key.endsWith('/overwrite-source.txt') && options?.onlyIf && !changedAfterHead) {
							changedAfterHead = true;
							await target.put(key, 'newer source');
						}
						return target.get(key, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const response = await handleWebDav(
			new Request('https://dav.example.com/overwrite-source.txt', {
				method: 'COPY',
				headers: { Destination: '/overwrite-destination.txt', Overwrite: 'T' },
			}),
			bucket,
			env.NOTES_DB,
		);

		expect(changedAfterHead).toBe(true);
		expect(response.status).toBe(409);
		expect(await env.bucket.get('fs/default/overwrite-destination.txt').then((object) => object?.text())).toBe(
			'preserve destination',
		);
	});

	it('never overwrites a destination that changes after COPY checks it', async () => {
		await SELF.fetch('https://dav.example.com/target-race-source.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'source',
		});
		await SELF.fetch('https://dav.example.com/target-race-destination.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'old destination',
		});
		let changedAfterHead = false;
		const bucket = new Proxy(env.bucket, {
			get(target, property) {
				if (property === 'put') {
					return async (key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) => {
						if (key.endsWith('/target-race-destination.txt') && options?.onlyIf && !changedAfterHead) {
							changedAfterHead = true;
							await target.put(key, 'newer destination');
						}
						return target.put(key, value, options);
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}) as R2Bucket;
		const response = await handleWebDav(
			new Request('https://dav.example.com/target-race-source.txt', {
				method: 'COPY',
				headers: { Destination: '/target-race-destination.txt', Overwrite: 'T' },
			}),
			bucket,
			env.NOTES_DB,
		);

		expect(changedAfterHead).toBe(true);
		expect(response.status).toBe(409);
		expect(await env.bucket.get('fs/default/target-race-destination.txt').then((object) => object?.text())).toBe(
			'newer destination',
		);
	});

	it('serializes exclusive locks and enforces descendant locks during MOVE', async () => {
		await SELF.fetch('https://dav.example.com/locked.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'locked',
		});
		const lockBody =
			'<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype><d:owner>test</d:owner></d:lockinfo>';
		const locks = await Promise.all(
			[0, 1].map(() =>
				SELF.fetch('https://dav.example.com/locked.txt', {
					method: 'LOCK',
					headers: { Authorization: basic, 'Content-Type': 'application/xml' },
					body: lockBody,
				}),
			),
		);
		expect(locks.map((response) => response.status).sort()).toEqual([200, 423]);

		await SELF.fetch('https://dav.example.com/folder/', { method: 'MKCOL', headers: { Authorization: basic } });
		await SELF.fetch('https://dav.example.com/folder/child.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'child',
		});
		const childLock = await SELF.fetch('https://dav.example.com/folder/child.txt', {
			method: 'LOCK',
			headers: { Authorization: basic, 'Content-Type': 'application/xml' },
			body: lockBody,
		});
		expect(childLock.status).toBe(200);
		const move = await SELF.fetch('https://dav.example.com/folder/', {
			method: 'MOVE',
			headers: { Authorization: basic, Destination: '/moved-folder/' },
		});
		expect(move.status).toBe(423);
		expect(await env.bucket.head('fs/default/folder/child.txt')).not.toBeNull();
		expect(await env.bucket.head('fs/default/moved-folder')).toBeNull();
	});

	it('re-roots depth locks during MOVE and removes unlocked lock-null resources', async () => {
		const lockBody =
			'<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>';
		await SELF.fetch('https://dav.example.com/locked-tree/', { method: 'MKCOL', headers: { Authorization: basic } });
		await SELF.fetch('https://dav.example.com/locked-tree/child.txt', {
			method: 'PUT',
			headers: { Authorization: basic },
			body: 'child',
		});
		const locked = await SELF.fetch('https://dav.example.com/locked-tree/', {
			method: 'LOCK',
			headers: { Authorization: basic, Depth: 'infinity', 'Content-Type': 'application/xml' },
			body: lockBody,
		});
		expect(locked.status).toBe(200);
		const token = locked.headers.get('Lock-Token')!;
		const moved = await SELF.fetch('https://dav.example.com/locked-tree/', {
			method: 'MOVE',
			headers: { Authorization: basic, Destination: '/moved-tree/', If: `(${token})` },
		});
		expect(moved.status).toBe(201);
		const discovery = await SELF.fetch('https://dav.example.com/moved-tree/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '0' },
		});
		expect(await discovery.text()).toContain('<lockroot><href>/moved-tree/</href></lockroot>');
		expect(
			await SELF.fetch('https://dav.example.com/moved-tree/child.txt', {
				method: 'PUT',
				headers: { Authorization: basic },
				body: 'blocked',
			}),
		).toMatchObject({ status: 423 });

		const lockNull = await handleWebDav(
			new Request('https://dav.example.com/temporary-lock-null.txt?ignored=1', {
				method: 'LOCK',
				headers: { 'Content-Type': 'application/xml' },
				body: lockBody,
			}),
			env.bucket,
			env.NOTES_DB,
		);
		expect(lockNull.status, await lockNull.clone().text()).toBe(201);
		expect(await env.bucket.head('fs/default/temporary-lock-null.txt')).not.toBeNull();
		const unlocked = await handleWebDav(
			new Request('https://dav.example.com/temporary-lock-null.txt', {
				method: 'UNLOCK',
				headers: { 'Lock-Token': lockNull.headers.get('Lock-Token')! },
			}),
			env.bucket,
			env.NOTES_DB,
		);
		expect(unlocked.status).toBe(204);
		expect(await env.bucket.head('fs/default/temporary-lock-null.txt')).toBeNull();
	});

	it('keeps WebDAV paths external while storing under the single-user prefix', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		const put = await SELF.fetch('https://dav.example.com/readme.txt', {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/plain' },
			body: 'webdav',
		});
		expect(put.status).toBe(201);
		expect(await env.bucket.get('fs/default/readme.txt').then((object) => object?.text())).toBe('webdav');
		const get = await SELF.fetch('https://dav.example.com/readme.txt', { headers: { Authorization: basic } });
		const etag = get.headers.get('ETag');
		expect(etag).toMatch(/^".+"$/);
		expect(get.headers.get('Last-Modified')).not.toBeNull();
		const unchanged = await SELF.fetch('https://dav.example.com/readme.txt', {
			headers: { Authorization: basic, 'If-None-Match': etag! },
		});
		expect(unchanged.status).toBe(304);
		expect(await unchanged.text()).toBe('');
		const failedWriteCondition = await SELF.fetch('https://dav.example.com/readme.txt', {
			headers: { Authorization: basic, 'If-Match': '"different"' },
		});
		expect(failedWriteCondition.status).toBe(412);

		const propfind = await SELF.fetch('https://dav.example.com/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '1' },
		});
		expect(propfind.status).toBe(207);
		const xml = await propfind.text();
		expect(xml).toContain('<href>/readme.txt</href>');
		expect(xml).not.toContain('fs/default');
	});

	it('atomically replaces files, rejects collection overwrite, and accepts relative MOVE destinations', async () => {
		const headers = { Authorization: basic };
		await SELF.fetch('https://dav.example.com/source/', { method: 'MKCOL', headers });
		await SELF.fetch('https://dav.example.com/destination/', { method: 'MKCOL', headers });
		await SELF.fetch('https://dav.example.com/source/current.txt', {
			method: 'PUT',
			headers,
			body: 'current',
		});
		await SELF.fetch('https://dav.example.com/destination/stale.txt', {
			method: 'PUT',
			headers,
			body: 'stale',
		});
		const copied = await SELF.fetch('https://dav.example.com/source/', {
			method: 'COPY',
			headers: { ...headers, Destination: '/destination/', Depth: 'infinity', Overwrite: 'T' },
		});
		expect(copied.status).toBe(409);
		expect(await env.bucket.get('fs/default/destination/stale.txt').then((object) => object?.text())).toBe('stale');
		expect(await env.bucket.head('fs/default/destination/current.txt')).toBeNull();
		const replaced = await SELF.fetch('https://dav.example.com/source/current.txt', {
			method: 'COPY',
			headers: { ...headers, Destination: '/destination/stale.txt', Overwrite: 'T' },
		});
		expect(replaced.status).toBe(204);
		expect(await env.bucket.get('fs/default/destination/stale.txt').then((object) => object?.text())).toBe('current');
		const moved = await SELF.fetch('https://dav.example.com/source/current.txt', {
			method: 'MOVE',
			headers: { ...headers, Destination: '/moved.txt' },
		});
		expect(moved.status).toBe(201);
		expect(await env.bucket.head('fs/default/source/current.txt')).toBeNull();
		expect(await env.bucket.head('fs/default/moved.txt')).not.toBeNull();
	});

	it('supports CalDAV discovery, event writes, query REPORT and JSON reads', async () => {
		const options = await SELF.fetch('https://dav.example.com/caldav/', { method: 'OPTIONS' });
		expect(options.headers.get('DAV')).toContain('calendar-access');
		const principal = await SELF.fetch('https://dav.example.com/caldav/default/', {
			method: 'PROPFIND',
			headers: { Authorization: basic, Depth: '0' },
		});
		expect(await principal.text()).toContain('calendar-home-set');

		const ics =
			'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:event-1\r\nDTSTART:20260717T090000Z\r\nDTEND:20260717T100000Z\r\nSUMMARY:Protocol test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
		const put = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/event-1.ics', {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/calendar' },
			body: ics,
		});
		expect(put.status).toBe(201);

		const report = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/', {
			method: 'REPORT',
			headers: { Authorization: basic, Depth: '1', 'Content-Type': 'application/xml' },
			body: '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260701T000000Z" end="20260801T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
		});
		expect(report.status).toBe(207);
		expect(await report.text()).toContain('Protocol test');

		const token = await login();
		const events = await SELF.fetch(
			'https://dav.example.com/api/v1/calendars/default/events?from=2026-07-01T00:00:00.000Z&to=2026-08-01T00:00:00.000Z',
			{
				headers: { Authorization: `Bearer ${token}` },
			},
		);
		const body = await events.json<{ ok: true; data: Array<{ uid: string; title: string }> }>();
		expect(body.data).toEqual([expect.objectContaining({ uid: 'event-1', title: 'Protocol test' })]);
	});

	it('keeps opaque CalDAV resource names and rejects stale JSON event mutations', async () => {
		const uid = '会议 / 東京@example';
		const resourceName = 'opaque-42.ics';
		const source = [
			'BEGIN:VCALENDAR',
			'VERSION:2.0',
			'BEGIN:VEVENT',
			`UID:${uid}`,
			'DTSTART:20260717T090000Z',
			'DTEND:20260717T100000Z',
			'SUMMARY:Opaque resource',
			'END:VEVENT',
			'END:VCALENDAR',
			'',
		].join('\r\n');
		const caldavPut = await SELF.fetch(`https://dav.example.com/caldav/default/calendars/default/${resourceName}`, {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/calendar' },
			body: source,
		});
		expect(caldavPut.status).toBe(201);
		expect(caldavPut.headers.get('ETag')).toMatch(/^".+"$/);

		const token = await login();
		const authorization = { Authorization: `Bearer ${token}` };
		const listed = await SELF.fetch(
			'https://dav.example.com/api/v1/calendars/default/events?from=2026-07-01T00:00:00Z&to=2026-08-01T00:00:00Z',
			{ headers: authorization },
		).then((response) => response.json<{ ok: true; data: CalendarEvent[] }>());
		const original = listed.data.find((event) => event.uid === uid)!;
		expect(original).toMatchObject({ resourceName, title: 'Opaque resource' });
		expect(original.etag).toMatch(/^".+"$/);

		const update = (title: string) =>
			SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
				method: 'POST',
				headers: { ...authorization, 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...original, title }),
			});
		const updates = await Promise.all([update('First update'), update('Second update')]);
		expect(updates.map((response) => response.status).sort()).toEqual([200, 412]);
		const successful = updates.find((response) => response.status === 200)!;
		const saved = await successful.json<{ ok: true; data: CalendarEvent }>();
		expect(saved.data.resourceName).toBe(resourceName);
		expect(saved.data.etag).not.toBe(original.etag);
		expect(await env.bucket.head(`caldav/default/calendars/default/${uid}.ics`)).toBeNull();

		const duplicate = await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
			method: 'POST',
			headers: { ...authorization, 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...saved.data, etag: undefined, title: 'Silent overwrite' }),
		});
		expect(duplicate.status).toBe(409);

		const eventUrl = `https://dav.example.com/api/v1/calendars/default/events/${encodeURIComponent(uid)}?resourceName=${encodeURIComponent(resourceName)}`;
		const staleDelete = await SELF.fetch(eventUrl, {
			method: 'DELETE',
			headers: { ...authorization, 'If-Match': original.etag! },
		});
		expect(staleDelete.status).toBe(412);
		expect(await env.bucket.head(`caldav/default/calendars/default/${resourceName}`)).not.toBeNull();
		const deleted = await SELF.fetch(eventUrl, {
			method: 'DELETE',
			headers: { ...authorization, 'If-Match': saved.data.etag! },
		});
		expect(deleted.status).toBe(200);
		expect(await env.bucket.head(`caldav/default/calendars/default/${resourceName}`)).toBeNull();
	});

	it('rejects aggregate calendar bodies before REPORT or JSON views allocate them', async () => {
		const token = await login();
		await SELF.fetch('https://dav.example.com/api/v1/calendars', {
			headers: { Authorization: `Bearer ${token}` },
		});
		const largeBody = 'x'.repeat(950 * 1024);
		await Promise.all(
			Array.from({ length: 9 }, (_, index) =>
				env.bucket.put(`caldav/default/calendars/default/large-${index}.ics`, largeBody, {
					httpMetadata: { contentType: 'text/calendar' },
				}),
			),
		);
		const report = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/', {
			method: 'REPORT',
			headers: { Authorization: basic, 'Content-Type': 'application/xml' },
			body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:prop><d:getetag/><c:calendar-data/></d:prop></c:calendar-query>',
		});
		expect(report.status).toBe(507);
		const api = await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(api.status).toBe(413);
	});

	it('rejects excessive calendar lists before fetching per-calendar metadata', async () => {
		const get = vi.fn(async () => {
			throw new Error('Metadata reads must be bounded');
		});
		const bucket = {
			list: vi.fn(async () => ({
				objects: Array.from({ length: 401 }, (_, index) => ({
					key: `caldav/default/calendars/extra-${index}`,
					customMetadata: { resourcetype: '<collection /><calendar xmlns="urn:ietf:params:xml:ns:caldav"/>' },
				})),
				truncated: false,
			})),
			get,
		} as unknown as R2Bucket;
		const response = await handleApi(new Request('https://dav.example.com/api/v1/calendars'), { ...env, bucket });
		expect(response.status).toBe(413);
		expect(get).not.toHaveBeenCalled();
	});

	it('converges concurrent calendar ctag bumps without false post-commit failures', async () => {
		await SELF.fetch('https://dav.example.com/', { headers: { Authorization: basic } });
		const marker = 'caldav/default/calendars/default';
		const before = (await env.bucket.head(marker))?.customMetadata?.ctag;
		const results = await Promise.all(Array.from({ length: 32 }, () => bumpCalendarCtag(env.bucket, 'default')));
		const after = (await env.bucket.head(marker))?.customMetadata?.ctag;
		expect(after).not.toBe(before);
		expect(results).toContain(after);
		expect(results.every((ctag) => typeof ctag === 'string' && ctag.length > 10)).toBe(true);
	});

	it('accepts recurring resources with same-UID exceptions and conservatively queries non-yearly rules', async () => {
		const recurring = [
			'BEGIN:VCALENDAR',
			'VERSION:2.0',
			'BEGIN:VEVENT',
			'UID:weekly-series',
			'DTSTART:20260801T090000Z',
			'DTEND:20260801T100000Z',
			'RRULE:FREQ=WEEKLY',
			'SUMMARY:Weekly master',
			'END:VEVENT',
			'BEGIN:VEVENT',
			'UID:weekly-series',
			'RECURRENCE-ID:20260808T090000Z',
			'DTSTART:20260809T090000Z',
			'DTEND:20260809T100000Z',
			'SUMMARY:Moved exception',
			'END:VEVENT',
			'END:VCALENDAR',
			'',
		].join('\r\n');
		const put = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/weekly.ics', {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/calendar' },
			body: recurring,
		});
		expect(put.status).toBe(201);
		expect((await env.bucket.head('caldav/default/calendars/default/weekly.ics'))?.customMetadata).toMatchObject({
			eventRecurrence: 'complex',
		});
		const report = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/', {
			method: 'REPORT',
			headers: { Authorization: basic, 'Content-Type': 'application/xml' },
			body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260901T000000Z" end="20260930T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
		});
		expect(report.status).toBe(207);
		expect(await report.text()).toContain('Weekly master');
		const token = await login();
		const jsonEvents = await SELF.fetch(
			'https://dav.example.com/api/v1/calendars/default/events?from=2026-08-01T00:00:00Z&to=2026-10-01T00:00:00Z',
			{ headers: { Authorization: `Bearer ${token}` } },
		).then((response) => response.json<{ ok: true; data: CalendarEvent[] }>());
		expect(jsonEvents.data.some((event) => event.uid === 'weekly-series')).toBe(false);
		const weeklyObject = await env.bucket.head('caldav/default/calendars/default/weekly.ics');
		const lossyUpdate = await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				uid: 'weekly-series',
				resourceName: 'weekly.ics',
				etag: weeklyObject?.httpEtag,
				title: 'Lossy update',
				start: '2026-08-01T09:00:00.000Z',
				end: '2026-08-01T10:00:00.000Z',
				allDay: false,
			}),
		});
		expect(lossyUpdate.status).toBe(409);
		expect(await env.bucket.get('caldav/default/calendars/default/weekly.ics').then((item) => item?.text())).toBe(
			recurring,
		);

		const invalid = recurring.replace('UID:weekly-series\r\nRECURRENCE-ID', 'UID:different-series\r\nRECURRENCE-ID');
		expect(
			await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/invalid-series.ics', {
				method: 'PUT',
				headers: { Authorization: basic, 'Content-Type': 'text/calendar' },
				body: invalid,
			}),
		).toMatchObject({ status: 400 });
	});

	it('lazily backfills legacy CalDAV range metadata without changing REPORT content or ETags', async () => {
		const key = 'caldav/default/calendars/default/legacy.ics';
		const ics =
			'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//legacy//EN\r\nBEGIN:VEVENT\r\nUID:legacy\r\nDTSTART:20260717T090000Z\r\nDTEND:20260717T100000Z\r\nSUMMARY:Legacy event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
		await env.bucket.put(key, ics, {
			httpMetadata: { contentType: 'text/calendar; charset=utf-8', cacheControl: 'private' },
			customMetadata: { importedBy: 'migration' },
		});
		const before = await env.bucket.head(key);
		const request = () =>
			SELF.fetch('https://dav.example.com/caldav/default/calendars/default/', {
				method: 'REPORT',
				headers: { Authorization: basic, Depth: '1', 'Content-Type': 'application/xml' },
				body: '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260701T000000Z" end="20260801T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
			});
		const first = await request();
		const firstBody = await first.text();
		const after = await env.bucket.head(key);
		expect(first.status).toBe(207);
		expect(firstBody).toContain('Legacy event');
		expect(firstBody).toContain(`<d:getetag>${before?.httpEtag.replaceAll('"', '&quot;')}</d:getetag>`);
		expect(after?.httpEtag).toBe(before?.httpEtag);
		expect(after?.customMetadata).toMatchObject({
			importedBy: 'migration',
			eventStart: '2026-07-17T09:00:00.000Z',
			eventEnd: '2026-07-17T10:00:00.000Z',
		});
		expect(after?.httpMetadata).toMatchObject({ contentType: 'text/calendar; charset=utf-8', cacheControl: 'private' });
		const second = await request();
		expect(await second.text()).toBe(firstBody);
		expect((await env.bucket.head(key))?.httpEtag).toBe(before?.httpEtag);
	});

	it('never overwrites a concurrent CalDAV update while backfilling legacy metadata', async () => {
		const key = 'caldav/default/calendars/default/race.ics';
		const legacy =
			'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//legacy//EN\r\nBEGIN:VEVENT\r\nUID:race\r\nDTSTART:20260717T090000Z\r\nDTEND:20260717T100000Z\r\nSUMMARY:Before race\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
		const current = legacy
			.replace('20260717T090000Z', '20260718T090000Z')
			.replace('20260717T100000Z', '20260718T100000Z')
			.replace('Before race', 'After race');
		await env.bucket.put(key, legacy);
		const originalGet = env.bucket.get.bind(env.bucket);
		let raced = false;
		const getSpy = vi.spyOn(env.bucket, 'get').mockImplementation(async (...args) => {
			if (!raced && args[0] === key) {
				raced = true;
				await env.bucket.put(key, current, {
					customMetadata: { eventStart: '2026-07-18T09:00:00.000Z', eventEnd: '2026-07-18T10:00:00.000Z' },
				});
			}
			return originalGet(...args);
		});
		let reportBody = '';
		try {
			const report = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/', {
				method: 'REPORT',
				headers: { Authorization: basic, 'Content-Type': 'application/xml' },
				body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260701T000000Z" end="20260801T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>',
			});
			expect(report.status).toBe(207);
			reportBody = await report.text();
		} finally {
			getSpy.mockRestore();
		}
		const currentObject = await env.bucket.head(key);
		expect(reportBody).toContain('After race');
		expect(reportBody).toContain(`<d:getetag>${currentObject?.httpEtag.replaceAll('"', '&quot;')}</d:getetag>`);
		expect(await env.bucket.get(key).then((object) => object?.text())).toBe(current);
		expect((await env.bucket.head(key))?.customMetadata).toMatchObject({
			eventStart: '2026-07-18T09:00:00.000Z',
			eventEnd: '2026-07-18T10:00:00.000Z',
		});
	});

	it('honors CalDAV conditional GET and PUT without advancing ctag on failure', async () => {
		const key = 'caldav/default/calendars/default/conditional.ics';
		const initial =
			'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:conditional\r\nDTSTART:20260717T090000Z\r\nDTEND:20260717T100000Z\r\nSUMMARY:Initial\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
		const created = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/conditional.ics', {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/calendar' },
			body: initial,
		});
		expect(created.status).toBe(201);
		const fetched = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/conditional.ics', {
			headers: { Authorization: basic },
		});
		const etag = fetched.headers.get('ETag')!;
		const unchanged = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/conditional.ics', {
			headers: { Authorization: basic, 'If-None-Match': etag },
		});
		expect(unchanged.status).toBe(304);
		const ctagBefore = (await env.bucket.head('caldav/default/calendars/default'))?.customMetadata?.ctag;
		const failed = await SELF.fetch('https://dav.example.com/caldav/default/calendars/default/conditional.ics', {
			method: 'PUT',
			headers: { Authorization: basic, 'Content-Type': 'text/calendar', 'If-Match': '"stale"' },
			body: initial.replace('Initial', 'Replacement'),
		});
		expect(failed.status).toBe(412);
		expect((await env.bucket.head('caldav/default/calendars/default'))?.customMetadata?.ctag).toBe(ctagBefore);
		expect(await env.bucket.get(key).then((object) => object?.text())).toBe(initial);
	});

	it('folds Unicode iCalendar lines by UTF-8 octets without splitting code points', () => {
		const title = '中文😀'.repeat(40);
		const source = createIcs({
			uid: 'unicode-fold',
			title,
			start: '2026-07-17T09:00:00.000Z',
			end: '2026-07-17T10:00:00.000Z',
			allDay: false,
			calendarId: 'default',
			description: 'safe\rATTENDEE:injected',
		});
		for (const line of source.split('\r\n')) {
			expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(75);
			expect(line).not.toContain('\uFFFD');
		}
		expect(source).not.toContain('\r\nATTENDEE:injected');
		expect(parseIcs(source, 'default').title).toBe(title);
	});

	it('rejects invalid or excessive calendar query ranges', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}` };
		expect(
			await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events?from=invalid&to=2026-01-01', {
				headers,
			}).then((response) => response.status),
		).toBe(400);
		expect(
			await SELF.fetch(
				'https://dav.example.com/api/v1/calendars/default/events?from=2000-01-01T00%3A00%3A00Z&to=2020-01-01T00%3A00%3A00Z',
				{ headers },
			).then((response) => response.status),
		).toBe(400);
		expect(
			await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
				method: 'POST',
				headers: { ...headers, 'Content-Type': 'application/json' },
				body: JSON.stringify({
					title: 'Invalid boolean',
					start: '2026-01-01T00:00:00Z',
					end: '2026-01-01T01:00:00Z',
					allDay: 'false',
				}),
			}).then((response) => response.status),
		).toBe(400);
	});

	it('repeats Gregorian and lunar birthdays on their correct annual dates', async () => {
		const token = await login();
		const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
		const create = (body: object) =>
			SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			});
		await create({
			uid: 'solar-birthday',
			title: 'Solar birthday',
			start: '2000-07-18T00:00:00.000Z',
			end: '2000-07-19T00:00:00.000Z',
			allDay: true,
			kind: 'birthday',
			calendarSystem: 'solar',
		});
		const originalLunar = Lunar.fromYmd(2026, 6, 5).getSolar();
		await create({
			uid: 'lunar-birthday',
			title: 'Lunar birthday',
			start: `${originalLunar.toYmd()}T00:00:00.000Z`,
			end: `${originalLunar.nextDay(1).toYmd()}T00:00:00.000Z`,
			allDay: true,
			kind: 'birthday',
			calendarSystem: 'lunar',
			lunarDate: { year: 2026, month: 6, day: 5, leap: false },
		});

		const response = await SELF.fetch(
			'https://dav.example.com/api/v1/calendars/default/events?from=2027-01-01T00:00:00.000Z&to=2028-01-01T00:00:00.000Z',
			{ headers },
		);
		const payload = await response.json<{
			ok: true;
			data: Array<{ uid: string; start: string; recurrence?: string; seriesStart?: string }>;
		}>();
		const nextLunar = Lunar.fromYmd(2027, 6, 5).getSolar().toYmd();
		expect(payload.data).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ uid: 'solar-birthday', start: '2027-07-18T00:00:00.000Z', recurrence: 'yearly' }),
				expect.objectContaining({ uid: 'lunar-birthday', start: `${nextLunar}T00:00:00.000Z`, recurrence: 'yearly' }),
			]),
		);
		expect(payload.data.find((event) => event.uid === 'solar-birthday')?.seriesStart).toBe('2000-07-18T00:00:00.000Z');
		const solarIcs = await env.bucket
			.get('caldav/default/calendars/default/solar-birthday.ics')
			.then((item) => item?.text());
		const lunarIcs = await env.bucket
			.get('caldav/default/calendars/default/lunar-birthday.ics')
			.then((item) => item?.text());
		expect(solarIcs).toContain('RRULE:FREQ=YEARLY');
		expect(lunarIcs).toContain('X-TRUESPACE-CALENDAR-SYSTEM:LUNAR');
		expect(lunarIcs).toContain('RDATE;VALUE=DATE:');
	});
});

describe('backend audit regressions', () => {
	const calendarUrl = 'https://dav.example.com/caldav/default/calendars/default/';
	const event: CalendarEvent = {
		uid: 'audit-event',
		title: 'Audit event',
		start: '2026-07-17T09:00:00.000Z',
		end: '2026-07-17T10:00:00.000Z',
		allDay: false,
		calendarId: 'default',
	};
	const query =
		'<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20260701T000000Z" end="20260801T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>';
	const withBucket = (overrides: Partial<R2Bucket>): Env => ({
		...env,
		bucket: new Proxy(env.bucket, {
			get(target, property) {
				const override = Reflect.get(overrides, property);
				if (override !== undefined) return override;
				const value = Reflect.get(target, property);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		}),
	});

	it('reads only multiget hrefs and explicitly reports missing resources', async () => {
		await ensureStorage(env.bucket);
		await env.bucket.put('caldav/default/calendars/default/audit-event.ics', createIcs(event));
		const list = vi.fn(async () => {
			throw new Error('Multiget must not scan the calendar');
		});
		const response = await handleCalDav(
			new Request(calendarUrl, {
				method: 'REPORT',
				body: `<c:calendar-multiget xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${calendarUrl}audit-event.ics</d:href><d:href>${calendarUrl}deleted.ics</d:href></c:calendar-multiget>`,
			}),
			withBucket({ list }),
		);
		expect(response.status).toBe(207);
		const source = await response.text();
		expect(source).toContain('Audit event');
		expect(source).toContain(
			'<d:href>/caldav/default/calendars/default/deleted.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status>',
		);
		expect(list).not.toHaveBeenCalled();
	});

	it('rechecks REPORT ranges against the current fetched object after a concurrent PUT', async () => {
		await ensureStorage(env.bucket);
		const key = 'caldav/default/calendars/default/audit-event.ics';
		await env.bucket.put(key, createIcs(event), { customMetadata: calendarEventMetadata(event) });
		const current = {
			...event,
			title: 'Moved outside query',
			start: '2026-09-17T09:00:00.000Z',
			end: '2026-09-17T10:00:00.000Z',
		};
		const originalGet = env.bucket.get.bind(env.bucket);
		const get = vi.fn(async (...args: Parameters<R2Bucket['get']>) => {
			if (args[0] === key)
				await env.bucket.put(key, createIcs(current), { customMetadata: calendarEventMetadata(current) });
			return originalGet(...args);
		}) as R2Bucket['get'];
		const response = await handleCalDav(
			new Request(calendarUrl, { method: 'REPORT', body: query }),
			withBucket({ get }),
		);
		expect(response.status).toBe(207);
		expect(await response.text()).not.toContain('Moved outside query');
	});

	it('rejects malformed XML and normalized-away calendar dates as client errors', async () => {
		await ensureStorage(env.bucket);
		for (const body of ['<c:calendar-query', query.replace('20260701T000000Z', '20260230T000000Z')]) {
			const response = await handleCalDav(new Request(calendarUrl, { method: 'REPORT', body }), env);
			expect(response.status).toBe(400);
		}
	});

	it('keeps all-day JSON responses, range metadata and ICS date values consistent', async () => {
		const token = await login();
		const response = await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				...event,
				start: '2026-07-17T12:00:00.000Z',
				end: '2026-07-18T12:00:00.000Z',
				allDay: true,
			}),
		});
		expect(response.status).toBe(201);
		const saved = await response.json<{ ok: true; data: CalendarEvent }>();
		expect(saved.data.start).toBe('2026-07-17T00:00:00.000Z');
		expect(saved.data.end).toBe('2026-07-18T00:00:00.000Z');
		const body = await env.bucket.get('caldav/default/calendars/default/audit-event.ics');
		expect(body?.customMetadata).toMatchObject({ eventStart: saved.data.start, eventEnd: saved.data.end });
		expect(parseIcs(await body!.text(), 'default')).toMatchObject({ start: saved.data.start, end: saved.data.end });
		const invalid = await SELF.fetch('https://dav.example.com/api/v1/calendars/default/events', {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...event, uid: 'invalid-all-day', allDay: true }),
		});
		expect(invalid.status).toBe(400);
	});

	it('skips February 29 annual occurrences in non-leap years instead of moving them to March', async () => {
		await ensureStorage(env.bucket);
		const leap = {
			...event,
			start: '2024-02-29T09:00:00.000Z',
			end: '2024-02-29T10:00:00.000Z',
			recurrence: 'yearly' as const,
		};
		await env.bucket.put('caldav/default/calendars/default/leap.ics', createIcs(leap), {
			customMetadata: calendarEventMetadata(leap),
		});
		const response = await handleApi(
			new Request('https://dav.example.com/api/v1/calendars/default/events?from=2025-01-01&to=2026-01-01'),
			env,
		);
		expect(await response.json()).toMatchObject({ ok: true, data: [] });
	});

	it('round-trips timed lunar annual events without hiding them as unsupported recurrence', async () => {
		await ensureStorage(env.bucket);
		const solar = Lunar.fromYmd(2026, 6, 5).getSolar().toYmd();
		const lunar: CalendarEvent = {
			...event,
			kind: 'event',
			calendarSystem: 'lunar',
			recurrence: 'yearly',
			start: `${solar}T09:00:00.000Z`,
			end: `${solar}T10:00:00.000Z`,
			lunarDate: { year: 2026, month: 6, day: 5, leap: false },
		};
		const source = createIcs(lunar);
		expect(source).not.toContain('RDATE;VALUE=DATE:');
		expect(source).toContain('RDATE:20260718T090000Z');
		const parsed = parseIcs(source, 'default');
		expect(parsed.recurrence).toBe('yearly');
		expect(isComplexCalendarEvent(parsed)).toBe(false);
		await env.bucket.put('caldav/default/calendars/default/lunar.ics', source, {
			customMetadata: calendarEventMetadata(lunar),
		});
		const response = await handleApi(
			new Request('https://dav.example.com/api/v1/calendars/default/events?from=2027-01-01&to=2028-01-01'),
			env,
		);
		const nextSolar = Lunar.fromYmd(2027, 6, 5).getSolar().toYmd();
		expect(await response.json()).toMatchObject({
			ok: true,
			data: [expect.objectContaining({ start: `${nextSolar}T09:00:00.000Z`, recurrence: 'yearly' })],
		});
	});

	it('includes instantaneous events at the inclusive beginning of a range', async () => {
		await ensureStorage(env.bucket);
		const instant = { ...event, start: '2026-07-01T00:00:00.000Z', end: '2026-07-01T00:00:00.000Z' };
		await env.bucket.put('caldav/default/calendars/default/instant.ics', createIcs(instant), {
			customMetadata: calendarEventMetadata(instant),
		});
		const response = await handleApi(
			new Request('https://dav.example.com/api/v1/calendars/default/events?from=2026-07-01&to=2026-08-01'),
			env,
		);
		expect(await response.json()).toMatchObject({ ok: true, data: [expect.objectContaining({ uid: event.uid })] });
		const report = await handleCalDav(new Request(calendarUrl, { method: 'REPORT', body: query }), env);
		expect(await report.text()).toContain('Audit event');
	});

	it('does not turn a failed calendar body read into a successful incomplete list', async () => {
		await ensureStorage(env.bucket);
		const key = 'caldav/default/calendars/default/audit-event.ics';
		await env.bucket.put(key, createIcs(event), { customMetadata: calendarEventMetadata(event) });
		const object = (await env.bucket.head(key))!;
		const get = vi.fn(async () => ({
			...object,
			body: new ReadableStream(),
			text: async () => {
				throw new Error('R2 read failed');
			},
		})) as unknown as R2Bucket['get'];
		const response = await handleApi(
			new Request('https://dav.example.com/api/v1/calendars/default/events'),
			withBucket({ get }),
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
	});

	it('preserves file write date preconditions through the JSON API adapter', async () => {
		const token = await login();
		await ensureStorage(env.bucket);
		await env.bucket.put('fs/default/conditional.txt', 'original');
		const response = await SELF.fetch('https://dav.example.com/api/v1/fs/content?path=conditional.txt', {
			method: 'PUT',
			headers: { Authorization: `Bearer ${token}`, 'If-Unmodified-Since': 'Sat, 01 Jan 2000 00:00:00 GMT' },
			body: 'replacement',
		});
		expect(response.status).toBe(412);
		expect(await env.bucket.get('fs/default/conditional.txt').then((body) => body?.text())).toBe('original');
	});

	it('rejects PUT on an existing collection without altering its marker or children', async () => {
		await ensureStorage(env.bucket);
		await env.bucket.put('fs/default/folder', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
		await env.bucket.put('fs/default/folder/child.txt', 'child');
		const response = await handleWebDav(
			new Request('https://dav.example.com/folder', { method: 'PUT', body: 'replacement' }),
			env.bucket,
			env.NOTES_DB,
		);
		expect(response.status).toBe(405);
		expect((await env.bucket.head('fs/default/folder'))?.size).toBe(0);
		expect(await env.bucket.head('fs/default/folder/child.txt')).not.toBeNull();
	});

	it('returns a CORS-visible API error on storage failure and allows logout without R2', async () => {
		const session = await createSession(new Request('https://dav.example.com/'), env);
		const head = vi.fn(async () => {
			throw new Error('Storage unavailable');
		});
		const failedEnv = withBucket({ head });
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			const response = await worker.fetch(
				new Request('https://dav.example.com/api/v1/fs', {
					headers: { Authorization: `Bearer ${session.token}`, Origin: 'https://app.example.com' },
				}),
				failedEnv,
			);
			expect(response.status).toBe(503);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
			expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
			const previousCalls = head.mock.calls.length;
			const logout = await worker.fetch(
				new Request('https://dav.example.com/api/v1/auth/logout', {
					method: 'POST',
					headers: { Authorization: `Bearer ${session.token}` },
				}),
				failedEnv,
			);
			expect(logout.status).toBe(200);
			expect(head).toHaveBeenCalledTimes(previousCalls);
		} finally {
			consoleError.mockRestore();
		}
	});

	it('routes slashless CalDAV discovery to the calendar handler', async () => {
		const response = await SELF.fetch('https://dav.example.com/caldav', { method: 'OPTIONS' });
		expect(response.headers.get('DAV')).toContain('calendar-access');
	});

	it('rejects overflowing ICS and JSON event dates before calendar normalization', async () => {
		await ensureStorage(env.bucket);
		for (const date of ['20260230', '20261301', '20260431']) {
			const source = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:invalid\r\nDTSTART;VALUE=DATE:${date}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
			const dav = await handleCalDav(new Request(`${calendarUrl}invalid.ics`, { method: 'PUT', body: source }), env);
			expect(dav.status).toBe(400);
			const isoDate = date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
			const api = await handleApi(
				new Request('https://dav.example.com/api/v1/calendars/default/events', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ title: 'Invalid', start: `${isoDate}T00:00:00Z`, end: '2027-02-01T00:00:00Z' }),
				}),
				env,
			);
			expect(api.status).toBe(400);
		}
		const overflow =
			'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:invalid\r\nDTSTART:20260228T250000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
		expect(() => parseIcs(overflow, 'default')).toThrow('invalid calendar time');
		const valid = parseIcs(overflow.replace('20260228T250000Z', '20240229T230000Z'), 'default');
		expect(valid.start).toBe('2024-02-29T23:00:00.000Z');
	});

	it('honors client preconditions before rewriting DAV properties', async () => {
		await ensureStorage(env.bucket);
		const original = await env.bucket.put('fs/default/properties.txt', 'original');
		const body =
			'<d:propertyupdate xmlns:d="DAV:" xmlns:x="urn:test"><d:set><d:prop><x:review>new</x:review></d:prop></d:set></d:propertyupdate>';
		for (const headers of [
			{ 'If-Match': '"stale"' },
			{ 'If-Unmodified-Since': 'Sat, 01 Jan 2000 00:00:00 GMT' },
		] as Record<string, string>[]) {
			const response = await handleWebDav(
				new Request('https://dav.example.com/properties.txt', {
					method: 'PROPPATCH',
					headers,
					body,
				}),
				env.bucket,
				env.NOTES_DB,
			);
			expect(response.status).toBe(412);
			expect((await env.bucket.head(original!.key))?.customMetadata).toEqual(original!.customMetadata);
		}
		const accepted = await handleWebDav(
			new Request('https://dav.example.com/properties.txt', {
				method: 'PROPPATCH',
				headers: { 'If-Match': original!.httpEtag },
				body,
			}),
			env.bucket,
			env.NOTES_DB,
		);
		expect(accepted.status).toBe(207);
		expect(await accepted.text()).toContain('HTTP/1.1 200 OK');
		expect((await env.bucket.head(original!.key))?.customMetadata).not.toEqual(original!.customMetadata);
	});

	it.each(['revoke', 'renew', 'expired-snapshot'] as const)(
		'keeps session renewal consistent with a concurrent %s',
		async (action) => {
			const request = new Request('https://dav.example.com/api/v1/auth/devices');
			const session = await createSession(request, env);
			const oldTime = new Date(Date.now() - SESSION_REFRESH_INTERVAL_MS - 1_000).toISOString();
			await env.NOTES_DB.prepare('UPDATE r2_webdav_sessions SET last_seen_at = ? WHERE id = ?')
				.bind(oldTime, session.id)
				.run();
			if (action === 'expired-snapshot')
				await env.NOTES_DB.prepare('UPDATE r2_webdav_sessions SET expires_at = ? WHERE id = ?')
					.bind(oldTime, session.id)
					.run();
			const newerSeen = new Date(Date.now() + 1_000).toISOString();
			const newerExpiry = new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString();
			let raced = false;
			const database = new Proxy(env.NOTES_DB, {
				get(target, property) {
					if (property === 'prepare')
						return (sql: string) => {
							const statement = target.prepare(sql);
							if (!sql.startsWith('SELECT id, user_id, last_seen_at, expires_at')) return statement;
							return {
								bind(...values: unknown[]) {
									const bound = statement.bind(...values);
									return {
										async first() {
											const result = await bound.first();
											raced = true;
											if (action === 'revoke')
												await target.prepare('DELETE FROM r2_webdav_sessions WHERE id = ?').bind(session.id).run();
											else
												await target
													.prepare('UPDATE r2_webdav_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?')
													.bind(newerSeen, newerExpiry, session.id)
													.run();
											return result;
										},
									};
								},
							};
						};
					const value = Reflect.get(target, property, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
			const authenticated = await authorizeSession(
				new Request(request, { headers: { Authorization: `Bearer ${session.token}` } }),
				{ ...env, NOTES_DB: database },
			);
			expect(raced).toBe(true);
			if (action === 'revoke') expect(authenticated).toBeNull();
			else {
				if (action === 'expired-snapshot') expect(authenticated).toBeNull();
				else expect(authenticated?.expiresAt).toBe(newerExpiry);
				expect(
					await env.NOTES_DB.prepare('SELECT last_seen_at, expires_at FROM r2_webdav_sessions WHERE id = ?')
						.bind(session.id)
						.first(),
				).toEqual({ last_seen_at: newerSeen, expires_at: newerExpiry });
			}
		},
	);

	it('repairs malformed session activity timestamps once instead of renewing on every request', async () => {
		const session = await createSession(new Request('https://dav.example.com/'), env);
		await env.NOTES_DB.prepare('UPDATE r2_webdav_sessions SET last_seen_at = ? WHERE id = ?')
			.bind('not-a-date', session.id)
			.run();
		const request = new Request('https://dav.example.com/api/v1/auth/devices', {
			headers: { Authorization: `Bearer ${session.token}` },
		});
		expect((await authorizeSession(request, env))?.refreshed).toBe(true);
		const row = await env.NOTES_DB.prepare('SELECT last_seen_at FROM r2_webdav_sessions WHERE id = ?')
			.bind(session.id)
			.first<{ last_seen_at: string }>();
		expect(Number.isFinite(Date.parse(row!.last_seen_at))).toBe(true);
		expect((await authorizeSession(request, env))?.refreshed).toBe(false);
	});

	it.each(['PROPPATCH', 'LOCK', 'UNLOCK'] as const)(
		'releases the fetched %s source after rejected or failed metadata writes',
		async (method) => {
			await ensureStorage(env.bucket);
			const path = `metadata-${method.toLowerCase()}.txt`;
			const key = `fs/default/${path}`;
			await env.bucket.put(key, 'original');
			const lockBody =
				'<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>';
			let token: string | null = null;
			if (method === 'UNLOCK') {
				const locked = await handleWebDav(
					new Request(`https://dav.example.com/${path}`, { method: 'LOCK', body: lockBody }),
					env.bucket,
					env.NOTES_DB,
				);
				expect(locked.status).toBe(200);
				token = locked.headers.get('Lock-Token');
				await locked.text();
			}
			const original = await env.bucket.head(key);
			for (const failure of ['precondition', 'storage']) {
				const cancel = vi.fn();
				const source = new ReadableStream<Uint8Array>({ cancel });
				const bucket = new Proxy(env.bucket, {
					get(target, property) {
						if (property === 'get')
							return async (requestedKey: string, options?: R2GetOptions) =>
								requestedKey === key ? { ...original, body: source } : target.get(requestedKey, options);
						if (property === 'put')
							return async () => {
								if (failure === 'storage') throw new Error('Injected metadata write failure');
								return null;
							};
						const value = Reflect.get(target, property, target);
						return typeof value === 'function' ? value.bind(target) : value;
					},
				});
				const pending = handleWebDav(
					new Request(`https://dav.example.com/${path}`, {
						method,
						headers: token ? { 'Lock-Token': token } : undefined,
						body:
							method === 'PROPPATCH'
								? '<d:propertyupdate xmlns:d="DAV:" xmlns:x="urn:test"><d:set><d:prop><x:review>new</x:review></d:prop></d:set></d:propertyupdate>'
								: method === 'LOCK'
									? lockBody
									: undefined,
					}),
					bucket,
					env.NOTES_DB,
				);
				if (failure === 'storage') await expect(pending).rejects.toThrow('Injected metadata write failure');
				else expect((await pending).status).toBe(412);
				expect(cancel).toHaveBeenCalledTimes(1);
				expect((await env.bucket.head(key))?.customMetadata).toEqual(original?.customMetadata);
			}
		},
	);

	it('requires an existing token for LOCK refresh and ignores its Depth header', async () => {
		await ensureStorage(env.bucket);
		await env.bucket.put('fs/default/refresh', '', { customMetadata: { resourcetype: '<collection />' } });
		const url = 'https://dav.example.com/refresh/';
		const anonymous = await handleWebDav(new Request(url, { method: 'LOCK' }), env.bucket, env.NOTES_DB);
		expect(anonymous.status).toBe(400);
		const stale = await handleWebDav(
			new Request(url, { method: 'LOCK', headers: { If: '(<urn:uuid:missing>)' } }),
			env.bucket,
			env.NOTES_DB,
		);
		expect(stale.status).toBe(412);
		const locked = await handleWebDav(
			new Request(url, {
				method: 'LOCK',
				headers: { Depth: '0' },
				body: '<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>',
			}),
			env.bucket,
			env.NOTES_DB,
		);
		expect(locked.status).toBe(200);
		const token = locked.headers.get('Lock-Token')!;
		await locked.text();
		for (const depth of ['infinity', 'invalid']) {
			const refreshed = await handleWebDav(
				new Request(url, { method: 'LOCK', headers: { If: `(${token})`, Depth: depth } }),
				env.bucket,
				env.NOTES_DB,
			);
			expect(refreshed.status).toBe(200);
			expect(refreshed.headers.has('Lock-Token')).toBe(false);
			expect(await refreshed.text()).toContain('<depth>0</depth>');
		}
		const child = await handleWebDav(
			new Request(`${url}child.txt`, { method: 'PUT', body: 'unlocked descendant' }),
			env.bucket,
			env.NOTES_DB,
		);
		expect(child.status).toBe(201);
	});

	it('rejects conflicting ancestor and descendant locks while allowing shared scopes', async () => {
		await ensureStorage(env.bucket);
		await env.bucket.put('fs/default/lock-conflicts', '', { customMetadata: { resourcetype: '<collection />' } });
		await env.bucket.put('fs/default/lock-conflicts/child.txt', 'child');
		const lock = (path: string, scope: 'shared' | 'exclusive', headers: Record<string, string> = {}) =>
			handleWebDav(
				new Request(`https://dav.example.com/lock-conflicts/${path}`, {
					method: 'LOCK',
					headers,
					body: `<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:${scope}/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>`,
				}),
				env.bucket,
				env.NOTES_DB,
			);
		const child = await lock('child.txt', 'exclusive');
		expect(child.status).toBe(200);
		const token = child.headers.get('Lock-Token')!;
		await child.text();
		for (const scope of ['shared', 'exclusive'] as const) {
			const parent = await lock('', scope, { If: `(${token})` });
			expect(parent.status).toBe(207);
			expect(await parent.text()).toContain('HTTP/1.1 423 Locked');
			expect((await env.bucket.head('fs/default/lock-conflicts'))?.customMetadata).toEqual({
				resourcetype: '<collection />',
			});
		}
		const unlocked = await handleWebDav(
			new Request('https://dav.example.com/lock-conflicts/child.txt', {
				method: 'UNLOCK',
				headers: { 'Lock-Token': token },
			}),
			env.bucket,
			env.NOTES_DB,
		);
		expect(unlocked.status).toBe(204);
		const sharedParent = await lock('', 'shared');
		expect(sharedParent.status).toBe(200);
		const parentToken = sharedParent.headers.get('Lock-Token')!;
		await sharedParent.text();
		expect((await lock('child.txt', 'exclusive', { If: `(${parentToken})` })).status).toBe(423);
		const sharedChild = await lock('child.txt', 'shared');
		expect(sharedChild.status).toBe(200);
		await sharedChild.text();
	});
});
