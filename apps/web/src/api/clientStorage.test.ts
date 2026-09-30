/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import {
	AI_MODEL_FALLBACK,
	aiChatMode,
	aiModelForAction,
	api,
	availableAiModels,
	hasSession,
	listenForSessionEnd,
	listenForSessionLifecycle,
	MAX_AI_MODELS_STORAGE_CHARACTERS,
	MAX_STORED_AI_MODELS,
	saveAiChatMode,
	saveAiModelForAction,
	saveAvailableAiModels,
} from './client';
import { trySetLocalStorage } from '../utils/storage';

const token = '00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

it('rejects oversized or over-count AI model preferences before parsing them', () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	localStorage.setItem('r2_ai_models', 'x'.repeat(MAX_AI_MODELS_STORAGE_CHARACTERS + 1));
	expect(availableAiModels()).toEqual(AI_MODEL_FALLBACK);
	expect(localStorage.getItem('r2_ai_models')).toBeNull();

	localStorage.setItem('r2_ai_models', JSON.stringify(Array(MAX_STORED_AI_MODELS + 1).fill('model')));
	expect(availableAiModels()).toEqual(AI_MODEL_FALLBACK);
	expect(localStorage.getItem('r2_ai_models')).toBeNull();
});

afterEach(async () => {
	if (hasSession()) await api.logout().catch(() => {});
	vi.unstubAllGlobals();
});

it('keeps a transient authenticated session and settings when storage is denied', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		removeItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
	});
	const requests: Request[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(new URL(String(input), location.origin), init));
			const pathname = new URL(String(input), location.origin).pathname;
			if (pathname.endsWith('/auth/login'))
				return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
			if (pathname.endsWith('/auth/devices')) return Response.json({ ok: true, data: [] });
			return Response.json({ ok: true, data: { loggedOut: true } });
		}),
	);

	expect(availableAiModels()).toEqual(AI_MODEL_FALLBACK);
	expect(aiModelForAction('chat')).toBe(AI_MODEL_FALLBACK[0]);
	expect(aiChatMode()).toBe('edit');
	expect(() => saveAvailableAiModels(['custom/model'])).not.toThrow();
	expect(() => saveAiModelForAction('chat', 'custom/model')).not.toThrow();
	expect(() => saveAiChatMode('ask')).not.toThrow();

	await api.login('person', 'secret');
	expect(hasSession()).toBe(true);
	await api.devices();
	expect(requests.at(-1)?.headers.get('Authorization')).toBe(`Bearer ${token}`);
	await api.logout();
	expect(hasSession()).toBe(false);
});

it('ends an expired session even when the server returns a non-JSON 401', async () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith('/auth/login'))
				return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
			return new Response('Unauthorized', { status: 401 });
		}),
	);
	await api.login('person', 'secret');
	const ended = vi.fn();
	const stop = listenForSessionEnd(ended);
	try {
		await expect(api.devices()).rejects.toMatchObject({ status: 401 });
		expect(hasSession()).toBe(false);
		expect(ended).toHaveBeenCalledOnce();
	} finally {
		stop();
	}
});

it('notifies this tab when the session ends in another tab', () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	const listener = vi.fn();
	const stop = listenForSessionEnd(listener);
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: 'previous-token' },
		newValue: { value: null },
	});
	window.dispatchEvent(event);

	expect(listener).toHaveBeenCalledOnce();
	stop();
});

it('reports a new cross-tab session when a credential is stored', () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	const started = vi.fn();
	const stop = listenForSessionLifecycle({ started });
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: null },
		newValue: { value: 'new-token' },
	});
	window.dispatchEvent(event);

	expect(started).toHaveBeenCalledOnce();
	stop();
});

it('discards the transient credential when another tab logs out', async () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } })),
	);
	await api.login('person', 'secret');
	const stop = listenForSessionLifecycle({ ended: vi.fn() });
	try {
		localStorage.removeItem('r2_session_token');
		window.dispatchEvent(new StorageEvent('storage', { key: 'r2_session_token', oldValue: token, newValue: null }));
		expect(hasSession()).toBe(false);
	} finally {
		stop();
	}
});

it('does not let a pending logout clear a newly established session', async () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	let completeLogout!: (response: Response) => void;
	const logoutResponse = new Promise<Response>((resolve) => {
		completeLogout = resolve;
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith('/auth/logout')) return logoutResponse;
			return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
		}),
	);
	await api.login('person', 'secret');
	const pending = api.logout();
	const rejected = expect(pending).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
	await api.login('person', 'secret');
	const ended = vi.fn();
	const stop = listenForSessionEnd(ended);
	try {
		completeLogout(Response.json({ ok: true, data: { loggedOut: true } }));
		await rejected;
		expect(hasSession()).toBe(true);
		expect(ended).not.toHaveBeenCalled();
	} finally {
		stop();
	}
});

it('suppresses stale logout notifications when cache cleanup finishes after a new login', async () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } })),
	);
	await api.login('person', 'secret');
	let finishCleanup!: () => void;
	const cleanup = vi.fn(
		() =>
			new Promise<boolean>((resolve) => {
				finishCleanup = () => resolve(true);
			}),
	);
	vi.stubGlobal('caches', { delete: cleanup });
	const pending = api.logout();
	await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
	await api.login('person', 'secret');
	const ended = vi.fn();
	const stop = listenForSessionEnd(ended);
	try {
		finishCleanup();
		await pending;
		expect(hasSession()).toBe(true);
		expect(ended).not.toHaveBeenCalled();
	} finally {
		stop();
		cleanup.mockResolvedValue(true);
	}
});

it('does not reopen account-storage writes after invalid credentials', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	await api.login('test', 'test');
	await api.logout();
	await expect(api.login('test', 'wrong')).rejects.toMatchObject({ status: 401 });
	expect(trySetLocalStorage('r2_notes_outbox_v1', 'private')).toBe(false);
});

it('treats preview caching as best effort when cache open or put fails', async () => {
	// Node's Response needs a Blob with stream(); jsdom's Blob lacks it on Node 22.
	// Match the native fetch realm so this test reaches the rejected cache.put.
	vi.stubGlobal('Blob', NodeBlob);
	const fetchPreview = vi.fn(async () => new Response('safe', { headers: { 'Content-Type': 'text/plain' } }));
	vi.stubGlobal('fetch', fetchPreview);
	const put = vi.fn().mockRejectedValue(new Error('quota'));
	const open = vi
		.fn()
		.mockRejectedValueOnce(new Error('cache disabled'))
		.mockResolvedValue({ match: vi.fn().mockResolvedValue(undefined), put, delete: vi.fn() });
	vi.stubGlobal('caches', {
		open,
		delete: vi.fn(),
	});
	expect(await (await api.previewFile('safe.txt', undefined, 10)).text()).toBe('safe');
	expect(await (await api.previewFile('safe.txt', undefined, 10)).text()).toBe('safe');
	expect(open).toHaveBeenCalledTimes(2);
	expect(put).toHaveBeenCalledOnce();
});

it('cancels a direct preview error body instead of buffering it', async () => {
	const cancel = vi.fn();
	vi.stubGlobal(
		'fetch',
		vi.fn(
			async () =>
				new Response(new ReadableStream<Uint8Array>({ cancel }), {
					status: 500,
				}),
		),
	);
	vi.stubGlobal('caches', { open: vi.fn().mockRejectedValue(new Error('cache disabled')), delete: vi.fn() });
	await expect(api.previewFile('failed.txt', undefined, 10)).rejects.toMatchObject({ status: 500 });
	expect(cancel).toHaveBeenCalledOnce();
});

it('uses the atomic PUT validator and rejects a missing committed ETag', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	vi.stubGlobal('caches', {
		open: vi.fn().mockResolvedValue({ delete: vi.fn().mockResolvedValue(true) }),
		delete: vi.fn(),
	});
	const request = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ ok: true, data: { status: 200, etag: '"committed-v2"' } }))
		.mockResolvedValueOnce(Response.json({ ok: true, data: { status: 200 } }));
	vi.stubGlobal('fetch', request);

	await expect(api.saveTextFile('note.md', 'v2', 'text/markdown', '"v1"')).resolves.toBe('"committed-v2"');
	expect(request).toHaveBeenCalledTimes(1);
	const firstRequest = new Request(
		new URL(String(request.mock.calls[0]![0]), location.origin),
		request.mock.calls[0]![1],
	);
	expect(firstRequest.headers.get('If-Match')).toBe('"v1"');
	await expect(api.saveTextFile('note.md', 'v3', 'text/markdown', '"committed-v2"')).rejects.toMatchObject({
		status: 502,
	});
	expect(request).toHaveBeenCalledTimes(2);
});

it('bounds cached preview bodies and deletes an oversized cache entry', async () => {
	const deleteEntry = vi.fn().mockResolvedValue(true);
	vi.stubGlobal('caches', {
		open: vi.fn().mockResolvedValue({
			match: vi.fn().mockResolvedValue(new Response('12345', { headers: { 'Content-Length': '5' } })),
			delete: deleteEntry,
		}),
		delete: vi.fn(),
	});
	vi.stubGlobal('fetch', vi.fn());
	await expect(api.previewFile('oversized.txt', undefined, 4)).rejects.toMatchObject({ status: 413 });
	expect(deleteEntry).toHaveBeenCalledOnce();
	expect(fetch).not.toHaveBeenCalled();
});

it('does not cache or return an old preview response after logout changes the session', async () => {
	let finishPreview!: (response: Response) => void;
	const previewResponse = new Promise<Response>((resolve) => {
		finishPreview = resolve;
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) => {
			const pathname = new URL(String(input), location.origin).pathname;
			if (pathname.endsWith('/auth/login'))
				return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
			if (pathname.endsWith('/auth/logout')) return Response.json({ ok: true, data: { loggedOut: true } });
			return previewResponse;
		}),
	);
	const put = vi.fn();
	vi.stubGlobal('caches', {
		open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue(undefined), put, delete: vi.fn() }),
		delete: vi.fn().mockResolvedValue(true),
	});
	await api.login('person', 'secret');
	const pending = api.previewFile('private.txt', undefined, 100);
	await Promise.resolve();
	await api.logout();
	finishPreview(new Response('private'));
	await expect(pending).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
	expect(put).not.toHaveBeenCalled();
});

it('does not let a delayed 401 from session A terminate a newer session B', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
		get length() {
			return values.size;
		},
		key: (index: number) => [...values.keys()][index] ?? null,
	});
	const tokenB = '00000000-0000-4000-8000-000000000001.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
	let loginCount = 0;
	let rejectOldModels!: (response: Response) => void;
	let oldModelsStarted!: () => void;
	const oldModelsReady = new Promise<void>((resolve) => {
		oldModelsStarted = resolve;
	});
	const oldModelsResponse = new Promise<Response>((resolve) => {
		rejectOldModels = resolve;
	});
	const requests: Request[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(new URL(String(input), location.origin), init);
			requests.push(request);
			const path = new URL(request.url).pathname;
			if (path.endsWith('/auth/login')) {
				loginCount += 1;
				return Response.json({
					ok: true,
					data: { token: loginCount === 1 ? token : tokenB, expiresAt: '2099-01-01T00:00:00.000Z' },
				});
			}
			if (path.endsWith('/auth/logout')) return Response.json({ ok: true, data: { loggedOut: true } });
			if (request.url.includes('resource=models')) {
				oldModelsStarted();
				return oldModelsResponse;
			}
			if (path.endsWith('/auth/devices')) return Response.json({ ok: true, data: [] });
			return Response.json({ ok: true, data: null });
		}),
	);

	await api.login('account-a', 'secret');
	const staleRequest = api.aiModels();
	await oldModelsReady;
	await api.logout();
	await api.login('account-b', 'secret');
	const ended = vi.fn();
	const stop = listenForSessionEnd(ended);
	rejectOldModels(Response.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }, { status: 401 }));
	await expect(staleRequest).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
	expect(hasSession()).toBe(true);
	expect(ended).not.toHaveBeenCalled();
	await api.devices();
	expect(requests.at(-1)?.headers.get('Authorization')).toBe(`Bearer ${tokenB}`);
	stop();
});

it('invalidates old requests when another tab replaces the credential', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('BroadcastChannel', undefined);
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	let finishOldRequest!: (response: Response) => void;
	const oldResponse = new Promise<Response>((resolve) => {
		finishOldRequest = resolve;
	});
	let deviceRequests = 0;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) => {
			const path = new URL(String(input), location.origin).pathname;
			if (path.endsWith('/auth/login'))
				return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
			if (path.endsWith('/auth/devices')) {
				deviceRequests += 1;
				return deviceRequests === 1 ? oldResponse : Response.json({ ok: true, data: [] });
			}
			return Response.json({ ok: true, data: { loggedOut: true } });
		}),
	);
	await api.login('account-a', 'secret');
	const stop = listenForSessionLifecycle({ started: vi.fn() });
	const staleRequest = api.devices();
	const tokenB = '00000000-0000-4000-8000-000000000001.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
	values.set('r2_session_token', tokenB);
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: token },
		newValue: { value: tokenB },
	});
	window.dispatchEvent(event);
	finishOldRequest(Response.json({ ok: true, data: [{ id: 'old-account-data' }] }));
	await expect(staleRequest).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
	await expect(api.devices()).resolves.toEqual([]);
	stop();
});

it('coalesces storage and BroadcastChannel echoes for one remote lifecycle change', () => {
	let messageListener: ((event: MessageEvent) => void) | undefined;
	class TestBroadcastChannel {
		addEventListener(_type: string, listener: (event: MessageEvent) => void) {
			messageListener = listener;
		}
		postMessage() {}
		close() {}
	}
	vi.stubGlobal('BroadcastChannel', TestBroadcastChannel);
	const ended = vi.fn();
	const stop = listenForSessionLifecycle({ ended });
	const credentialEvent = new Event('storage');
	Object.defineProperties(credentialEvent, {
		key: { value: 'r2_session_token' },
		oldValue: { value: token },
		newValue: { value: null },
	});
	window.dispatchEvent(credentialEvent);
	const testSessionEvent = new Event('storage');
	Object.defineProperties(testSessionEvent, {
		key: { value: 'r2_local_test_session' },
		oldValue: { value: '1' },
		newValue: { value: null },
	});
	window.dispatchEvent(testSessionEvent);
	messageListener?.({ data: { type: 'logout', sourceId: 'another-tab' } } as MessageEvent);
	expect(ended).toHaveBeenCalledOnce();
	stop();
});

it('aborts an in-flight XHR upload when the account session changes', async () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	let upload: TestXhr | undefined;
	class TestXhr {
		status = 0;
		withCredentials = false;
		aborted = false;
		listeners = new Map<string, Array<() => void>>();
		upload = { addEventListener: vi.fn() };
		constructor() {
			upload = this;
		}
		open() {}
		setRequestHeader() {}
		addEventListener(type: string, listener: () => void) {
			this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
		}
		send() {}
		abort() {
			this.aborted = true;
			for (const listener of this.listeners.get('abort') ?? []) listener();
		}
	}
	vi.stubGlobal('XMLHttpRequest', TestXhr);
	const stop = listenForSessionLifecycle({ started: vi.fn() });
	const pending = api.upload('large.bin', new File(['content'], 'large.bin'), vi.fn());
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: token },
		newValue: { value: `${token}x` },
	});
	window.dispatchEvent(event);
	await expect(pending).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
	expect(upload?.aborted).toBe(true);
	stop();
});
