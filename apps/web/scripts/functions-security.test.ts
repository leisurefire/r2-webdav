import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../functions/_shared/session', async (importOriginal) => ({
	...(await importOriginal<typeof import('../functions/_shared/session')>()),
	authenticatedUser: async () => 'test-user',
	cookieMutationAllowed: () => true,
}));

import { onRequest as handleAi, readStreamedAnswer, saveChatAnswer } from '../functions/api/v1/ai';
import { onRequest as handleNotes } from '../functions/api/v1/notes/[[id]]';

const noteId = '10000000-0000-4000-8000-000000000001';
const chatId = '20000000-0000-4000-8000-000000000002';
const concurrentChatId = '30000000-0000-4000-8000-000000000003';
const folderId = '40000000-0000-4000-8000-000000000004';
const descendantId = '50000000-0000-4000-8000-000000000005';

interface ChatDatabaseControl {
	value: string;
	conflicts: number;
	updateCalls: number;
	injectOnConflict?: string;
}

function chatDatabase(control: ChatDatabaseControl): D1Database {
	return {
		prepare(sql: string) {
			let values: unknown[] = [];
			return {
				bind(...next: unknown[]) {
					values = next;
					return this;
				},
				async first() {
					if (sql.startsWith('SELECT ai_chats')) return { ai_chats: control.value };
					throw new Error(`Unexpected first(): ${sql}`);
				},
				async run() {
					if (!sql.startsWith('UPDATE r2_webdav_notes SET ai_chats')) {
						throw new Error(`Unexpected run(): ${sql}`);
					}
					control.updateCalls += 1;
					if (control.conflicts > 0) {
						control.conflicts -= 1;
						if (control.injectOnConflict) control.value = control.injectOnConflict;
						return { meta: { changes: 0 } };
					}
					const [next, , , expected] = values as [string, string, string, string];
					if (control.value !== expected) return { meta: { changes: 0 } };
					control.value = next;
					return { meta: { changes: 1 } };
				},
			} as unknown as D1PreparedStatement;
		},
	} as unknown as D1Database;
}

function storedChat(id: string, title: string) {
	return {
		id,
		title,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		contextKey: '',
		contextLabel: '',
		messages: [],
	};
}

interface NoteDatabaseControl {
	title: string;
	content: string;
	updatedAt: string;
	exists?: boolean;
}

function noteDatabase(control: NoteDatabaseControl): D1Database {
	return {
		prepare(sql: string) {
			let values: unknown[] = [];
			return {
				bind(...next: unknown[]) {
					values = next;
					return this;
				},
				async first() {
					if (control.exists === false) return null;
					if (sql.startsWith('UPDATE r2_webdav_notes SET title = ?')) {
						const [title, updatedAt, , , , expectedUpdatedAt] = values as string[];
						if (control.updatedAt !== expectedUpdatedAt) return null;
						control.title = title;
						control.updatedAt = updatedAt;
						return {
							id: noteId,
							title: control.title,
							content: control.content,
							is_pinned: 0,
							is_archived: 0,
							created_at: '2026-01-01T00:00:00.000Z',
							updated_at: control.updatedAt,
							accessed_at: control.updatedAt,
							folder_id: null,
						};
					}
					if (sql.startsWith('SELECT updated_at')) return { updated_at: control.updatedAt };
					if (sql.startsWith('SELECT id FROM')) return { id: noteId };
					if (sql.startsWith('SELECT id, title, content')) {
						return {
							id: noteId,
							title: control.title,
							content: control.content,
							is_pinned: 0,
							is_archived: 0,
							created_at: '2026-01-01T00:00:00.000Z',
							updated_at: control.updatedAt,
							accessed_at: control.updatedAt,
							folder_id: null,
						};
					}
					throw new Error(`Unexpected first(): ${sql}`);
				},
				async run() {
					if (sql.startsWith('DELETE FROM r2_webdav_notes')) {
						const [, , expectedUpdatedAt] = values as string[];
						if (control.exists === false || control.updatedAt !== expectedUpdatedAt) {
							return { meta: { changes: 0 } };
						}
						control.exists = false;
						return { meta: { changes: 1 } };
					}
					throw new Error(`Unexpected run(): ${sql}`);
				},
			} as unknown as D1PreparedStatement;
		},
	} as unknown as D1Database;
}

async function aiMutation(
	database: D1Database,
	chat = storedChat(chatId, 'Mine'),
	apiKey = 'test-key',
): Promise<Response> {
	return handleAi({
		request: new Request(`https://app.example.test/api/v1/ai?resource=chats&noteId=${noteId}&chatId=${chatId}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
			body: JSON.stringify({ chat }),
		}),
		env: { NOTES_DB: database, API_KEY: apiKey },
		params: {},
		waitUntil: () => undefined,
	} as unknown as Parameters<typeof handleAi>[0]);
}

async function aiPatch(database: D1Database, messages: Array<{ role: 'user' | 'assistant'; content: string }>) {
	return handleAi({
		request: new Request(`https://app.example.test/api/v1/ai?resource=chats&noteId=${noteId}&chatId=${chatId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
			body: JSON.stringify({ messages }),
		}),
		env: { NOTES_DB: database, API_KEY: 'test-key' },
		params: {},
		waitUntil: () => undefined,
	} as unknown as Parameters<typeof handleAi>[0]);
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe('Pages Functions security boundaries', () => {
	it.each([
		{ method: 'GET', path: '', params: {} },
		{ method: 'GET', path: `/${noteId}`, params: { id: noteId } },
		{ method: 'GET', path: '/folders', params: { id: ['folders'] } },
		{ method: 'PATCH', path: `/${noteId}`, params: { id: noteId } },
		{ method: 'DELETE', path: `/${noteId}`, params: { id: noteId } },
	])(
		'keeps asynchronous $method $path database failures inside the JSON error boundary',
		async ({ method, path, params }) => {
			vi.spyOn(console, 'error').mockImplementation(() => undefined);
			const failQuery = async () => {
				throw new Error('D1_ERROR: Network connection lost.');
			};
			const database = {
				prepare: () => ({
					bind() {
						return this;
					},
					first: failQuery,
					all: failQuery,
					run: failQuery,
				}),
			} as unknown as D1Database;
			const response = await handleNotes({
				request: new Request(`https://app.example.test/api/v1/notes${path}`, {
					method,
					headers: { 'Content-Type': 'application/json', 'If-Match': '"2026-01-01T00:00:00.000Z"' },
					...(method === 'PATCH'
						? { body: JSON.stringify({ title: 'New title', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }) }
						: {}),
				}),
				env: { NOTES_DB: database },
				params,
			} as unknown as Parameters<typeof handleNotes>[0]);
			expect(response.status).toBe(500);
			expect(response.headers.get('Cache-Control')).toBe('no-store');
			expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
		},
	);

	it.each([
		{ method: 'POST', path: '', params: {}, body: { title: 'New note' } },
		{ method: 'POST', path: '/folders', params: { id: ['folders'] }, body: { name: 'New folder' } },
		{
			method: 'PATCH',
			path: `/folders/${folderId}`,
			params: { id: ['folders', folderId] },
			body: { name: 'Renamed', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
		},
		{ method: 'DELETE', path: `/folders/${folderId}`, params: { id: ['folders', folderId] } },
	])('distinguishes constraints from storage outages for $method $path', async ({ method, path, params, body }) => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		for (const [message, status, code] of [
			['D1_ERROR: Network connection lost.', 500, 'INTERNAL_ERROR'],
			['D1_ERROR: UNIQUE constraint failed: r2_webdav_notes.id: SQLITE_CONSTRAINT', 409, 'CONFLICT'],
		] as const) {
			const failWrite = async () => {
				throw new Error(message);
			};
			const database = {
				prepare(sql: string) {
					return {
						bind() {
							return this;
						},
						async first() {
							if (sql.startsWith('UPDATE ')) return failWrite();
							if (sql.startsWith('WITH RECURSIVE'))
								return { count: 0, creates_cycle: 0, max_depth: 0, subtree_depth: 1 };
							if (sql.startsWith('SELECT id, name, parent_id') || sql.startsWith('SELECT parent_id, updated_at')) {
								return { id: folderId, name: 'Original', parent_id: null, updated_at: '2026-01-01T00:00:00.000Z' };
							}
							return null;
						},
						run: failWrite,
					};
				},
				batch: failWrite,
			} as unknown as D1Database;
			const response = await handleNotes({
				request: new Request(`https://app.example.test/api/v1/notes${path}`, {
					method,
					headers: { 'Content-Type': 'application/json', 'If-Match': '"2026-01-01T00:00:00.000Z"' },
					...(body ? { body: JSON.stringify(body) } : {}),
				}),
				env: { NOTES_DB: database },
				params,
			} as unknown as Parameters<typeof handleNotes>[0]);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ ok: false, error: { code } });
		}
	});

	it('retries ai_chats CAS conflicts without losing a concurrent chat', async () => {
		const concurrent = JSON.stringify([storedChat(concurrentChatId, 'Concurrent')]);
		const control: ChatDatabaseControl = {
			value: '[]',
			conflicts: 1,
			updateCalls: 0,
			injectOnConflict: concurrent,
		};
		const response = await aiMutation(chatDatabase(control));
		expect(response.status).toBe(200);
		expect(control.updateCalls).toBe(2);
		expect(JSON.parse(control.value).map((chat: { id: string }) => chat.id)).toEqual([chatId, concurrentChatId]);
	});

	it('allows local chat history mutations when no upstream API key is configured', async () => {
		const control: ChatDatabaseControl = { value: '[]', conflicts: 0, updateCalls: 0 };
		const response = await aiMutation(chatDatabase(control), storedChat(chatId, 'Offline'), '');
		expect(response.status).toBe(200);
		expect(JSON.parse(control.value)[0]).toMatchObject({ id: chatId, title: 'Offline' });
	});

	it('stops ai_chats CAS retries at the bounded conflict limit', async () => {
		const control: ChatDatabaseControl = { value: '[]', conflicts: 100, updateCalls: 0 };
		const response = await aiMutation(chatDatabase(control));
		expect(response.status).toBe(409);
		expect(control.updateCalls).toBe(12);
	});

	it('returns the fitted chat that was actually committed at the storage boundary', async () => {
		const messages = Array.from({ length: 80 }, (_, index) => ({
			role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
			content: String(index).padStart(2, '0') + 'x'.repeat(25_498),
		}));
		const requested = { ...storedChat(chatId, 'Large'), messages };
		const control: ChatDatabaseControl = { value: '[]', conflicts: 0, updateCalls: 0 };
		const response = await aiMutation(chatDatabase(control), requested);
		expect(response.status).toBe(200);
		const payload = await response.json<{ data: { chat: { messages: unknown[] } } }>();
		const committed = JSON.parse(control.value)[0] as { id: string; messages: unknown[] };
		expect(committed.id).toBe(chatId);
		expect(committed.messages.length).toBeLessThan(messages.length);
		expect(payload.data.chat.messages).toEqual(committed.messages);
		expect(new TextEncoder().encode(control.value).byteLength).toBeLessThanOrEqual(2_000_000);
	});

	it('prioritizes a patched later chat over older chats at the column limit', async () => {
		const oldMessages = Array.from({ length: 17 }, (_, index) => ({
			role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
			content: 'o'.repeat(100_000),
		}));
		const initial = [{ ...storedChat(concurrentChatId, 'Old'), messages: oldMessages }, storedChat(chatId, 'Target')];
		const control: ChatDatabaseControl = {
			value: JSON.stringify(initial),
			conflicts: 0,
			updateCalls: 0,
		};
		const targetMessages = Array.from({ length: 4 }, (_, index) => ({
			role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
			content: 'n'.repeat(100_000),
		}));
		const response = await aiPatch(chatDatabase(control), targetMessages);
		expect(response.status).toBe(200);
		const committed = JSON.parse(control.value) as Array<{ id: string; messages: unknown[] }>;
		expect(committed[0].id).toBe(chatId);
		expect(committed[0].messages).toHaveLength(4);
		const payload = await response.json<{ data: { chat: { id: string; messages: unknown[] } } }>();
		expect(payload.data.chat).toMatchObject(committed[0]);
	});

	it('preserves an interleaved review PATCH and archives a turn only once', async () => {
		const latestChange = {
			from: 0,
			to: 3,
			original: 'old',
			generated: 'new',
			status: 'active' as const,
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		const reviewed = { ...storedChat(chatId, 'Reviewed'), latestChange };
		const control: ChatDatabaseControl = {
			value: JSON.stringify([storedChat(chatId, 'Before review')]),
			conflicts: 1,
			updateCalls: 0,
			injectOnConflict: JSON.stringify([reviewed]),
		};
		const database = chatDatabase(control);
		const input = { noteId, conversationId: chatId, text: 'question' };
		await saveChatAnswer({ NOTES_DB: database, API_KEY: 'test-key' }, 'test-user', input, 'answer');
		let committed = JSON.parse(control.value)[0] as {
			latestChange?: typeof latestChange;
			messages: Array<{ role: string; content: string }>;
		};
		expect(committed.latestChange).toEqual(latestChange);
		expect(committed.messages.map(({ role, content }) => [role, content])).toEqual([
			['user', 'question'],
			['assistant', 'answer'],
		]);

		await saveChatAnswer({ NOTES_DB: database, API_KEY: 'test-key' }, 'test-user', input, 'answer');
		committed = JSON.parse(control.value)[0];
		expect(committed.messages).toHaveLength(2);
		expect(committed.latestChange).toEqual(latestChange);
	});

	it('parses CRLF SSE frames split across chunks and stops at DONE', async () => {
		const pieces = [
			'data: {"choices":[{"delta":{"content":"hello"}}]}\r',
			'\n\r\ndata: {"choices":[{"delta":{"content":" world"}}]}\r\n',
			'\r\ndata: [DONE]\r\n\r\n',
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
				controller.close();
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('hello world');
		expect(stream.locked).toBe(false);
	});

	it('cancels and releases an unfinished SSE source after DONE', async () => {
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
			},
			cancel() {
				cancelled = true;
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('');
		expect(cancelled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	it('parses bare-CR SSE delimiters across chunk boundaries', async () => {
		const pieces = [
			'data: {"choices":[{"delta":{"content":"bare"}}]}\r',
			'\rdata: {"choices":[{"delta":{"content":" CR"}}]}\r\rdata: [DONE]\r',
			'\r',
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
				controller.close();
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('bare CR');
	});

	it('reassembles a surrogate pair split across SSE delta frames', async () => {
		const frames = [
			`data: ${JSON.stringify({ choices: [{ delta: { content: '\uD83D' } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: '' } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: '\uDE00' } }] })}\n\n`,
			'data: [DONE]\n\n',
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
				controller.close();
			},
		});
		expect(await readStreamedAnswer(stream)).toBe('😀');
	});

	it('best-effort cancels a failed upstream response without changing its 502 classification', async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
				throw new Error('cancel failed');
			},
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(body, { status: 500 })),
		);
		const response = await handleAi({
			request: new Request('https://app.example.test/api/v1/ai?resource=models', {
				headers: { Authorization: 'Bearer test' },
			}),
			env: { NOTES_DB: chatDatabase({ value: '[]', conflicts: 0, updateCalls: 0 }), API_KEY: 'test-key' },
			params: {},
			waitUntil: () => undefined,
		} as unknown as Parameters<typeof handleAi>[0]);
		expect(response.status).toBe(502);
		expect(cancelled).toBe(true);
	});

	it('best-effort cancels unsupported request bodies while preserving 415 responses', async () => {
		for (const target of ['ai', 'notes'] as const) {
			let cancelled = false;
			const body = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
					throw new Error('cancel failed');
				},
			});
			const request = new Request(`https://app.example.test/api/v1/${target}`, {
				method: 'POST',
				headers: { Authorization: 'Bearer test', 'Content-Type': 'text/plain' },
				body,
				duplex: 'half',
			} as RequestInit & { duplex: 'half' });
			const database = chatDatabase({ value: '[]', conflicts: 0, updateCalls: 0 });
			const response =
				target === 'ai'
					? await handleAi({
							request,
							env: { NOTES_DB: database, API_KEY: 'test-key' },
							params: {},
							waitUntil: () => undefined,
						} as unknown as Parameters<typeof handleAi>[0])
					: await handleNotes({
							request,
							env: { NOTES_DB: database },
							params: {},
						} as unknown as Parameters<typeof handleNotes>[0]);
			expect(response.status).toBe(415);
			expect(cancelled).toBe(true);
		}
	});

	it('cancels request bodies rejected before a mutation handler reads them', async () => {
		for (const target of ['ai', 'notes'] as const) {
			let cancelled = false;
			const body = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
				},
			});
			const request = new Request(
				target === 'ai'
					? 'https://app.example.test/api/v1/ai?resource=unknown'
					: 'https://app.example.test/api/v1/notes',
				{
					method: target === 'ai' ? 'PATCH' : 'PUT',
					headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
					body,
					duplex: 'half',
				} as RequestInit & { duplex: 'half' },
			);
			const response =
				target === 'ai'
					? await handleAi({
							request,
							env: { NOTES_DB: chatDatabase({ value: '[]', conflicts: 0, updateCalls: 0 }), API_KEY: '' },
							params: {},
							waitUntil: () => undefined,
						} as unknown as Parameters<typeof handleAi>[0])
					: await handleNotes({
							request,
							env: { NOTES_DB: chatDatabase({ value: '[]', conflicts: 0, updateCalls: 0 }) },
							params: {},
						} as unknown as Parameters<typeof handleNotes>[0]);
			expect(response.status).toBe(target === 'ai' ? 404 : 405);
			expect(cancelled).toBe(true);
		}
	});

	it('allows only one concurrent note text update for the same expected version', async () => {
		const expectedUpdatedAt = '2026-01-01T00:00:00.000Z';
		const control: NoteDatabaseControl = { title: 'Before', content: '', updatedAt: expectedUpdatedAt };
		const database = noteDatabase(control);
		const update = (title: string) =>
			handleNotes({
				request: new Request(`https://app.example.test/api/v1/notes/${noteId}`, {
					method: 'PATCH',
					headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
					body: JSON.stringify({ title, expectedUpdatedAt }),
				}),
				env: { NOTES_DB: database },
				params: { id: noteId },
			} as unknown as Parameters<typeof handleNotes>[0]);
		const responses = await Promise.all([update('First'), update('Second')]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
		expect(['First', 'Second']).toContain(control.title);
		expect(Date.parse(control.updatedAt)).toBeGreaterThan(Date.parse(expectedUpdatedAt));
	});

	it('rejects empty note-folder references before touching D1', async () => {
		const requests = [
			{
				url: 'https://app.example.test/api/v1/notes',
				method: 'POST',
				body: { title: 'Note', folderId: '' },
				params: { id: [] },
			},
			{
				url: `https://app.example.test/api/v1/notes/${noteId}`,
				method: 'PATCH',
				body: { folderId: '', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
				params: { id: noteId },
			},
			{
				url: 'https://app.example.test/api/v1/notes/folders',
				method: 'POST',
				body: { name: 'Folder', parentId: '' },
				params: { id: ['folders'] },
			},
			{
				url: `https://app.example.test/api/v1/notes/folders/${folderId}`,
				method: 'PATCH',
				body: { parentId: '', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
				params: { id: ['folders', folderId] },
			},
		];
		for (const testCase of requests) {
			const response = await handleNotes({
				request: new Request(testCase.url, {
					method: testCase.method,
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(testCase.body),
				}),
				env: {
					NOTES_DB: {
						prepare() {
							throw new Error('invalid folder references must not reach D1');
						},
					} as unknown as D1Database,
				},
				params: testCase.params,
			} as never);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
		}
	});

	it('rejects a stale note deletion and accepts the current version', async () => {
		const control: NoteDatabaseControl = {
			title: 'Current',
			content: 'new content',
			updatedAt: '2026-01-02T00:00:00.000Z',
			exists: true,
		};
		const database = noteDatabase(control);
		const remove = (version: string) =>
			handleNotes({
				request: new Request(`https://app.example.test/api/v1/notes/${noteId}`, {
					method: 'DELETE',
					headers: { Authorization: 'Bearer test', 'If-Match': `"${version}"` },
				}),
				env: { NOTES_DB: database },
				params: { id: noteId },
			} as unknown as Parameters<typeof handleNotes>[0]);
		expect((await remove('2026-01-01T00:00:00.000Z')).status).toBe(409);
		expect(control.exists).toBe(true);
		expect((await remove(control.updatedAt)).status).toBe(200);
		expect(control.exists).toBe(false);
	});

	it('rejects a folder move whose recursive ancestry contains itself', async () => {
		const database = {
			prepare(sql: string) {
				return {
					bind() {
						return this;
					},
					async first() {
						if (sql.includes('SELECT id, name, parent_id')) {
							return {
								id: folderId,
								name: 'Parent',
								parent_id: null,
								updated_at: '2026-01-01T00:00:00.000Z',
							};
						}
						if (sql.includes('WITH RECURSIVE')) {
							return { count: 2, creates_cycle: 1, max_depth: 2, subtree_depth: 1 };
						}
						throw new Error(`Unexpected first(): ${sql}`);
					},
				} as unknown as D1PreparedStatement;
			},
		} as unknown as D1Database;
		const response = await handleNotes({
			request: new Request('https://app.example.test/api/v1/notes/folders/id', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
				body: JSON.stringify({ parentId: descendantId, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }),
			}),
			env: { NOTES_DB: database },
			params: { id: ['folders', folderId] },
		} as unknown as Parameters<typeof handleNotes>[0]);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
	});

	it('rejects a folder move when parent depth plus subtree height exceeds the limit', async () => {
		const database = {
			prepare(sql: string) {
				return {
					bind() {
						return this;
					},
					async first() {
						if (sql.includes('SELECT id, name, parent_id')) {
							return {
								id: folderId,
								name: 'Subtree',
								parent_id: null,
								updated_at: '2026-01-01T00:00:00.000Z',
							};
						}
						if (sql.includes('WITH RECURSIVE')) {
							return { count: 90, creates_cycle: 0, max_depth: 90, subtree_depth: 11 };
						}
						throw new Error(`Unexpected first(): ${sql}`);
					},
				} as unknown as D1PreparedStatement;
			},
		} as unknown as D1Database;
		const response = await handleNotes({
			request: new Request(`https://app.example.test/api/v1/notes/folders/${folderId}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					parentId: descendantId,
					expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
				}),
			}),
			env: { NOTES_DB: database },
			params: { id: ['folders', folderId] },
		} as unknown as Parameters<typeof handleNotes>[0]);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
	});

	it('rejects stale folder PATCH and DELETE versions before mutating D1', async () => {
		const currentVersion = '2026-01-02T00:00:00.000Z';
		let batchCalled = false;
		const database = {
			prepare(sql: string) {
				return {
					bind() {
						return this;
					},
					async first() {
						if (sql.includes('SELECT id, name, parent_id')) {
							return { id: folderId, name: 'Current', parent_id: null, updated_at: currentVersion };
						}
						if (sql.includes('SELECT parent_id, updated_at')) {
							return { parent_id: null, updated_at: currentVersion };
						}
						throw new Error(`Unexpected first(): ${sql}`);
					},
				} as unknown as D1PreparedStatement;
			},
			async batch() {
				batchCalled = true;
				throw new Error('stale folder mutations must not enter a batch');
			},
		} as unknown as D1Database;
		const staleVersion = '2026-01-01T00:00:00.000Z';
		const patch = await handleNotes({
			request: new Request(`https://app.example.test/api/v1/notes/folders/${folderId}`, {
				method: 'PATCH',
				headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: 'Stale', expectedUpdatedAt: staleVersion }),
			}),
			env: { NOTES_DB: database },
			params: { id: ['folders', folderId] },
		} as unknown as Parameters<typeof handleNotes>[0]);
		const remove = await handleNotes({
			request: new Request(`https://app.example.test/api/v1/notes/folders/${folderId}`, {
				method: 'DELETE',
				headers: { Authorization: 'Bearer test', 'If-Match': `"${staleVersion}"` },
			}),
			env: { NOTES_DB: database },
			params: { id: ['folders', folderId] },
		} as unknown as Parameters<typeof handleNotes>[0]);
		expect([patch.status, remove.status]).toEqual([409, 409]);
		expect(batchCalled).toBe(false);
	});

	it('leaves notes and children untouched when a folder DELETE loses its batch CAS', async () => {
		const expectedVersion = '2026-01-01T00:00:00.000Z';
		const concurrentVersion = '2026-01-02T00:00:00.000Z';
		const state = { targetVersion: expectedVersion, noteFolder: folderId, childParent: folderId };
		type BoundStatement = D1PreparedStatement & { testSql: string; testValues: unknown[] };
		const database = {
			prepare(sql: string) {
				const statement = {
					testSql: sql,
					testValues: [] as unknown[],
					bind(...values: unknown[]) {
						this.testValues = values;
						return this;
					},
					async first() {
						if (sql.includes('SELECT parent_id, updated_at')) {
							return { parent_id: null, updated_at: expectedVersion };
						}
						if (sql.includes('SELECT child.id')) {
							// The target changes after the pre-read but before the atomic batch.
							state.targetVersion = concurrentVersion;
							return null;
						}
						if (sql.startsWith('SELECT id FROM r2_webdav_note_folders')) return { id: folderId };
						throw new Error(`Unexpected first(): ${sql}`);
					},
				};
				return statement as unknown as D1PreparedStatement;
			},
			async batch(statements: D1PreparedStatement[]) {
				const bound = statements as BoundStatement[];
				expect(bound).toHaveLength(3);
				// Every reparent is gated by the same target version as the DELETE,
				// so a failed final CAS cannot commit orphaning side effects.
				expect(bound[0].testSql).toContain('target.updated_at = ?');
				expect(bound[1].testSql).toContain('target.updated_at = ?');
				const targetStillExpected = state.targetVersion === expectedVersion;
				if (targetStillExpected) {
					state.noteFolder = 'root';
					state.childParent = 'root';
				}
				return [
					{ meta: { changes: targetStillExpected ? 1 : 0 } },
					{ meta: { changes: targetStillExpected ? 1 : 0 } },
					{ meta: { changes: 0 } },
				] as unknown as D1Result<unknown>[];
			},
		} as unknown as D1Database;

		const response = await handleNotes({
			request: new Request(`https://app.example.test/api/v1/notes/folders/${folderId}`, {
				method: 'DELETE',
				headers: { Authorization: 'Bearer test', 'If-Match': `"${expectedVersion}"` },
			}),
			env: { NOTES_DB: database },
			params: { id: ['folders', folderId] },
		} as unknown as Parameters<typeof handleNotes>[0]);
		expect(response.status).toBe(409);
		expect(state).toMatchObject({ targetVersion: concurrentVersion, noteFolder: folderId, childParent: folderId });
	});

	it('rejects pathological OFFSET pagination before querying D1', async () => {
		const database = {
			prepare() {
				throw new Error('pagination boundary must run before D1');
			},
		} as unknown as D1Database;
		const response = await handleNotes({
			request: new Request('https://app.example.test/api/v1/notes?page=1000000&limit=50&content=meta', {
				headers: { Authorization: 'Bearer test' },
			}),
			env: { NOTES_DB: database },
			params: {},
		} as unknown as Parameters<typeof handleNotes>[0]);
		expect(response.status).toBe(400);
	});

	it('rejects invalid internal-link title filters before querying D1', async () => {
		const database = {
			prepare() {
				throw new Error('invalid title filters must not reach D1');
			},
		} as unknown as D1Database;
		for (const title of ['', 'x'.repeat(201), 'unsafe\u0000title']) {
			const response = await handleNotes({
				request: new Request(`https://app.example.test/api/v1/notes?title=${encodeURIComponent(title)}`, {
					headers: { Authorization: 'Bearer test' },
				}),
				env: { NOTES_DB: database },
				params: {},
			} as unknown as Parameters<typeof handleNotes>[0]);
			expect(response.status).toBe(400);
		}
	});

	it.each([
		{
			label: 'new note title',
			url: 'https://app.example.test/api/v1/notes',
			method: 'POST',
			params: {},
			body: { title: 'unsafe\u0000title' },
		},
		{
			label: 'updated note title',
			url: `https://app.example.test/api/v1/notes/${noteId}`,
			method: 'PATCH',
			params: { id: noteId },
			body: { title: 'unsafe\ntitle', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
		},
		{
			label: 'new folder name',
			url: 'https://app.example.test/api/v1/notes/folders',
			method: 'POST',
			params: { id: ['folders'] },
			body: { name: 'unsafe\u0085folder' },
		},
		{
			label: 'renamed folder',
			url: `https://app.example.test/api/v1/notes/folders/${folderId}`,
			method: 'PATCH',
			params: { id: ['folders', folderId] },
			body: { name: 'unsafe\rfolder', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
		},
	])('rejects control characters in $label before persistence', async ({ url, method, params, body }) => {
		const database = {
			prepare() {
				throw new Error('invalid names must not reach D1');
			},
		} as unknown as D1Database;
		const response = await handleNotes({
			request: new Request(url, {
				method,
				headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			}),
			env: { NOTES_DB: database },
			params,
		} as unknown as Parameters<typeof handleNotes>[0]);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
	});
});
