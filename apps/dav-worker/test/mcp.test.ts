import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyD1Migrations, env, type D1Migration } from 'cloudflare:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import worker from '../src';
import { createSession } from '../src/auth';
import { ensureDatabase } from '../src/shared/database';
import { ensureStorage, invalidateStorageInitialization } from '../src/shared/storage';
import { MCP_SCOPES, type McpScope } from '../src/mcp/auth';

const origin = 'https://dav.example.com';
let session: string;
const enabledEnv = () => ({ ...env, MCP_ENABLED: 'true' });
const fetchWorker = (request: Request) => worker.fetch(request, enabledEnv());

async function admin(path = '', init: RequestInit = {}): Promise<Response> {
	return fetchWorker(
		new Request(`${origin}/api/v1/auth/mcp-tokens${path}`, {
			...init,
			headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json', ...init.headers },
		}),
	);
}

async function issue(scopes: readonly McpScope[] = MCP_SCOPES): Promise<{ id: string; token: string }> {
	const response = await admin('', {
		method: 'POST',
		body: JSON.stringify({ name: 'test-agent', scopes, filePrefix: 'ai', calendarIds: ['default'] }),
	});
	expect(response.status).toBe(201);
	return (await response.json<{ data: { id: string; token: string } }>()).data;
}

async function rpc(token: string, body: unknown, headers: HeadersInit = {}): Promise<Response> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Authorization', `Bearer ${token}`);
	if (!requestHeaders.has('Content-Type')) requestHeaders.set('Content-Type', 'application/json');
	if (!requestHeaders.has('Accept')) requestHeaders.set('Accept', 'application/json, text/event-stream');
	return fetchWorker(
		new Request(`${origin}/mcp`, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) }),
	);
}

async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
	const response = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
	expect(response.status).toBe(200);
	const message = await response.json<{ result: CallToolResult; error?: unknown }>();
	expect(message.error).toBeUndefined();
	return message.result;
}

function data<T = Record<string, unknown>>(result: CallToolResult): T {
	expect(result.isError).toBe(false);
	return (result.structuredContent as { data: T }).data;
}

beforeEach(async () => {
	await applyD1Migrations(env.NOTES_DB, (env as typeof env & { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
	await ensureDatabase(env);
	await env.NOTES_DB.exec(
		'DELETE FROM r2_webdav_mcp_tokens; DELETE FROM r2_webdav_notes; DELETE FROM r2_webdav_sessions; DELETE FROM r2_webdav_metadata_leases;',
	);
	invalidateStorageInitialization(env.bucket);
	let cursor: string | undefined;
	do {
		const page = await env.bucket.list({ cursor });
		if (page.objects.length) await env.bucket.delete(page.objects.map((object) => object.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	session = (await createSession(new Request(origin), env)).token;
});

describe('MCP authorization and transport', () => {
	it('is opt-in, requires a dedicated token and rejects untrusted origins on every method', async () => {
		expect((await worker.fetch(new Request(`${origin}/mcp`), env)).status).toBe(404);
		for (const authorization of ['', `Bearer ${session}`, `Basic ${btoa('test-user:test-password')}`]) {
			const response = await fetchWorker(
				new Request(`${origin}/mcp`, { headers: { Authorization: authorization, Cookie: `r2_session=${session}` } }),
			);
			expect(response.status).toBe(401);
			expect(response.headers.get('Cache-Control')).toBe('no-store');
		}
		for (const method of ['GET', 'POST', 'OPTIONS', 'DELETE']) {
			expect(
				(await fetchWorker(new Request(`${origin}/mcp`, { method, headers: { Origin: 'https://evil.example' } })))
					.status,
			).toBe(403);
		}
		const { token } = await issue();
		expect(
			(await fetchWorker(new Request('http://remote.example/mcp', { headers: { Authorization: `Bearer ${token}` } })))
				.status,
		).toBe(403);
		expect(
			(await fetchWorker(new Request(`${origin}/mcp`, { headers: { Authorization: `Bearer ${token}` } }))).status,
		).toBe(405);
	});

	it('uses the official SDK client for initialization, discovery and a complete note operation', async () => {
		const { token } = await issue(['notes:read', 'notes:write']);
		const client = new Client({ name: 'integration-test', version: '1.0.0' });
		const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
			fetch: async (input, init) => fetchWorker(new Request(input as string, init)),
		});
		try {
			await client.connect(transport);
			expect(transport.sessionId).toBeUndefined();
			const list = await client.listTools();
			expect(list.tools.map((tool) => tool.name)).toEqual(['notes_list', 'notes_get', 'notes_create', 'notes_update']);
			const id = crypto.randomUUID();
			const result = await client.callTool({
				name: 'notes_create',
				arguments: { id, title: 'SDK integration', content: '你好' },
			});
			expect(result.isError).toBe(false);
			expect(
				(
					await env.NOTES_DB.prepare('SELECT content FROM r2_webdav_notes WHERE id = ?')
						.bind(id)
						.first<{ content: string }>()
				)?.content,
			).toBe('你好');
		} finally {
			await client.close();
		}
	});

	it('isolates MCP credentials from browser, DAV, CalDAV and token administration', async () => {
		const { token } = await issue();
		for (const path of ['/api/v1/auth/mcp-tokens', '/api/v1/fs', '/ai', '/caldav/']) {
			expect(
				(await fetchWorker(new Request(`${origin}${path}`, { headers: { Authorization: `Bearer ${token}` } }))).status,
			).toBe(401);
		}
	});

	it('stores only hashes, lists no secret, expires and revokes immediately', async () => {
		const { id, token } = await issue();
		const row = await env.NOTES_DB.prepare('SELECT token_hash FROM r2_webdav_mcp_tokens WHERE id = ?')
			.bind(id)
			.first<{ token_hash: string }>();
		expect(row?.token_hash).toMatch(/^[a-f0-9]{64}$/);
		expect(await (await admin()).text()).not.toContain(token);
		expect((await admin(`/${id}`, { method: 'DELETE' })).status).toBe(200);
		expect((await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
		const expired = await issue();
		await env.NOTES_DB.prepare('UPDATE r2_webdav_mcp_tokens SET expires_at = 0 WHERE id = ?').bind(expired.id).run();
		expect((await rpc(expired.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
	});

	it('rejects unsafe token grants and bounds active tokens atomically', async () => {
		for (const input of [
			{ scopes: ['*'] },
			{ scopes: ['files:write'], filePrefix: '' },
			{ scopes: ['files:write'], filePrefix: '../private' },
			{ scopes: ['calendar:write'], calendarIds: [] },
			{ scopes: ['calendar:read'], calendarIds: ['..'] },
			{ scopes: ['notes:read'], expiresInDays: 0 },
			{ scopes: ['notes:read'], expiresInDays: 91 },
		]) {
			expect((await admin('', { method: 'POST', body: JSON.stringify({ name: 'test', ...input }) })).status).toBe(400);
		}
		const outcomes = await Promise.all(
			Array.from({ length: 22 }, () =>
				admin('', { method: 'POST', body: JSON.stringify({ name: 'test', scopes: ['notes:read'] }) }),
			),
		);
		expect(outcomes.filter((response) => response.status === 201)).toHaveLength(20);
		expect(outcomes.filter((response) => response.status === 409)).toHaveLength(2);
	});

	it('uses a database rate limit shared across requests and returns Retry-After', async () => {
		const { id, token } = await issue();
		await env.NOTES_DB.prepare('UPDATE r2_webdav_mcp_tokens SET rate_window = ?, requests = 59 WHERE id = ?')
			.bind(Math.floor(Date.now() / 60_000), id)
			.run();
		const outcomes = await Promise.all(
			Array.from({ length: 3 }, () => rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' })),
		);
		expect(outcomes.filter((response) => response.status === 200)).toHaveLength(1);
		const limited = outcomes.filter((response) => response.status === 429);
		expect(limited).toHaveLength(2);
		expect(Number(limited[0].headers.get('Retry-After'))).toBeGreaterThan(0);
		// A request started in an older window must not rewind a newer window or reset its quota.
		await env.NOTES_DB.prepare('UPDATE r2_webdav_mcp_tokens SET rate_window = ?, requests = 60 WHERE id = ?')
			.bind(Math.floor(Date.now() / 60_000) + 1, id)
			.run();
		expect((await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(429);
	});

	it('rejects batches, malformed JSON, oversized streaming input and unsupported protocol versions', async () => {
		const { token } = await issue();
		expect((await rpc(token, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status).toBe(400);
		expect(
			(await rpc(token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '2099-01-01' })).status,
		).toBe(400);
		expect((await rpc(token, { value: 'x'.repeat(512 * 1024) })).status).toBe(413);
		const response = await fetchWorker(
			new Request(`${origin}/mcp`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
				body: '{',
			}),
		);
		expect(response.status).toBe(400);
		expect((await response.json<{ error: { code: number } }>()).error.code).toBe(-32700);
	});

	it('does not expose ungranted tools and strictly validates tool arguments', async () => {
		const { token } = await issue(['notes:read']);
		const response = await rpc(token, {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'notes_create', arguments: { id: crypto.randomUUID(), title: 'forbidden' } },
		});
		const message = await response.json<{ error?: unknown; result?: { isError: boolean } }>();
		expect(Boolean(message.error) || message.result?.isError).toBe(true);
		expect((await call(token, 'notes_list', { unexpected: 'field' })).isError).toBe(true);
	});
});

describe('MCP storage tools', () => {
	it('confines files to a directory and uses conditional create/overwrite', async () => {
		const { token } = await issue();
		data(await call(token, 'files_create_directory', { path: 'ai' }));
		for (const path of ['secret.txt', 'ai-other/file', 'ai/../secret', 'ai\\secret', '/ai/file', 'ai//file']) {
			expect((await call(token, 'files_upload', { path, contentBase64: btoa('no') })).isError).toBe(true);
		}
		const first = data<{ etag: string }>(
			await call(token, 'files_upload', { path: 'ai/file.txt', contentBase64: btoa('one') }),
		);
		expect((await call(token, 'files_upload', { path: 'ai/file.txt', contentBase64: btoa('two') })).isError).toBe(true);
		data(await call(token, 'files_upload', { path: 'ai/file.txt', contentBase64: btoa('two'), etag: first.etag }));
		expect(
			(await call(token, 'files_upload', { path: 'ai/file.txt', contentBase64: btoa('three'), etag: first.etag }))
				.isError,
		).toBe(true);
		expect(
			(await call(token, 'files_upload', { path: 'ai/file.txt', contentBase64: btoa('three'), etag: '*' })).isError,
		).toBe(true);
		expect(await (await env.bucket.get('fs/default/ai/file.txt'))?.text()).toBe('two');
		const listing = data<{ entries: { path: string }[] }>(await call(token, 'files_list', { path: 'ai' }));
		expect(listing.entries.map((entry) => entry.path)).toEqual(['ai/file.txt']);
		expect((await call(token, 'files_list', { path: '' })).isError).toBe(true);
	});

	it('rejects oversized and invalid base64 uploads without storing objects', async () => {
		const { token } = await issue();
		data(await call(token, 'files_create_directory', { path: 'ai' }));
		for (const contentBase64 of ['not base64!', btoa('a'.repeat(256 * 1024 + 1))]) {
			expect((await call(token, 'files_upload', { path: 'ai/large.bin', contentBase64 })).isError).toBe(true);
		}
		expect(await env.bucket.head('fs/default/ai/large.bin')).toBeNull();
		data(await call(token, 'files_upload', { path: 'ai/boundary.bin', contentBase64: btoa('a'.repeat(256 * 1024)) }));
		expect((await env.bucket.head('fs/default/ai/boundary.bin'))?.size).toBe(256 * 1024);
	});

	it('bounds each file listing to one R2 page and never mixes prefixes', async () => {
		const { token } = await issue();
		await Promise.all(
			['ai/one', 'ai/two', 'ai/three', 'private/hidden'].map((path) => env.bucket.put(`fs/default/${path}`, 'test')),
		);
		const list = vi.spyOn(env.bucket, 'list');
		try {
			const first = data<{ entries: { path: string }[]; nextCursor: string }>(
				await call(token, 'files_list', { path: 'ai', limit: 2 }),
			);
			expect(list).toHaveBeenCalledTimes(1);
			expect(first.entries).toHaveLength(2);
			expect(first.nextCursor).toBeTruthy();
			const second = data<{ entries: { path: string }[]; nextCursor: null }>(
				await call(token, 'files_list', { path: 'ai', limit: 2, cursor: first.nextCursor }),
			);
			expect(list).toHaveBeenCalledTimes(2);
			expect(second.entries).toHaveLength(1);
			expect(second.nextCursor).toBeNull();
			expect([...first.entries, ...second.entries].every((entry) => entry.path.startsWith('ai/'))).toBe(true);
		} finally {
			list.mockRestore();
		}
	});

	it('records only tool metadata and returns bounded results', async () => {
		const { token } = await issue();
		const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
		try {
			data(
				await call(token, 'notes_create', { id: crypto.randomUUID(), title: 'private-title', content: 'private-body' }),
			);
			const logged = JSON.stringify(log.mock.calls);
			expect(logged).toContain('notes_create');
			for (const secret of [token, 'private-title', 'private-body']) expect(logged).not.toContain(secret);
		} finally {
			log.mockRestore();
		}
		const id = crypto.randomUUID();
		data(await call(token, 'notes_create', { id, title: 'Large note' }));
		await env.NOTES_DB.prepare('UPDATE r2_webdav_notes SET content = ? WHERE id = ?')
			.bind('x'.repeat(1024 * 1024), id)
			.run();
		expect((await call(token, 'notes_get', { id })).isError).toBe(true);
	});

	it('preserves WebDAV locks on AI uploads', async () => {
		const { token } = await issue();
		data(await call(token, 'files_create_directory', { path: 'ai' }));
		const first = data<{ etag: string }>(
			await call(token, 'files_upload', { path: 'ai/locked.txt', contentBase64: btoa('one') }),
		);
		const lock = await fetchWorker(
			new Request(`${origin}/ai/locked.txt`, {
				method: 'LOCK',
				headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/xml' },
				body: '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>',
			}),
		);
		expect(lock.ok).toBe(true);
		expect(
			(await call(token, 'files_upload', { path: 'ai/locked.txt', contentBase64: btoa('two'), etag: first.etag }))
				.isError,
		).toBe(true);
		expect(await (await env.bucket.get('fs/default/ai/locked.txt'))?.text()).toBe('one');
	});

	it('creates, lists, patches, archives and deletes notes with optimistic concurrency', async () => {
		const { token } = await issue();
		const id = crypto.randomUUID();
		const note = data<{ updatedAt: string }>(
			await call(token, 'notes_create', { id, title: 'First', content: 'Keep me' }),
		);
		expect((await call(token, 'notes_create', { id, title: 'Duplicate' })).isError).toBe(true);
		const listing = data<{ items: { content: string }[] }>(await call(token, 'notes_list'));
		expect(listing.items[0].content).toBe('');
		const outcomes = await Promise.all(
			['A', 'B'].map((title) => call(token, 'notes_update', { id, title, expectedUpdatedAt: note.updatedAt })),
		);
		expect(outcomes.filter((result) => !result.isError)).toHaveLength(1);
		expect(outcomes.filter((result) => result.isError)).toHaveLength(1);
		const current = data<{ updatedAt: string; content: string }>(await call(token, 'notes_get', { id }));
		expect(current.content).toBe('Keep me');
		expect((await call(token, 'notes_delete', { id, expectedUpdatedAt: note.updatedAt })).isError).toBe(true);
		const archived = data<{ updatedAt: string }>(
			await call(token, 'notes_update', { id, archived: true, expectedUpdatedAt: current.updatedAt }),
		);
		data(await call(token, 'notes_delete', { id, expectedUpdatedAt: archived.updatedAt }));
		expect((await call(token, 'notes_get', { id })).isError).toBe(true);
	});

	it('restricts calendar access and preserves fields on versioned event patches', async () => {
		const { token } = await issue();
		await ensureStorage(env.bucket);
		data(await call(token, 'calendar_list'));
		const fields = {
			calendarId: 'default',
			uid: crypto.randomUUID(),
			title: 'Meeting',
			start: '2026-10-02T10:00:00+08:00',
			end: '2026-10-02T11:00:00+08:00',
			description: 'Keep description',
		};
		expect((await call(token, 'calendar_create_event', { ...fields, calendarId: 'private' })).isError).toBe(true);
		const created = data<{ etag: string; resourceName: string }>(await call(token, 'calendar_create_event', fields));
		expect((await call(token, 'calendar_create_event', fields)).isError).toBe(true);
		const identity = { calendarId: 'default', uid: fields.uid, resourceName: created.resourceName, etag: created.etag };
		const updated = data<{ etag: string; description: string }>(
			await call(token, 'calendar_update_event', { ...identity, changes: { title: 'Changed' } }),
		);
		expect(updated.description).toBe('Keep description');
		expect((await call(token, 'calendar_update_event', { ...identity, changes: { title: 'Stale' } })).isError).toBe(
			true,
		);
		const events = data<{ title: string }[]>(
			await call(token, 'calendar_list_events', {
				calendarId: 'default',
				from: '2026-10-01T00:00:00Z',
				to: '2026-10-04T00:00:00Z',
			}),
		);
		expect(events[0].title).toBe('Changed');
		expect(
			(
				await call(token, 'calendar_list_events', {
					calendarId: 'default',
					from: '2026-01-01T00:00:00Z',
					to: '2027-01-01T00:00:00Z',
				})
			).isError,
		).toBe(true);
		expect((await call(token, 'calendar_delete_event', identity)).isError).toBe(true);
		data(await call(token, 'calendar_delete_event', { ...identity, etag: updated.etag }));
	});
});
