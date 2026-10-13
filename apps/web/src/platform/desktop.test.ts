/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
	invoke: vi.fn(),
	listen: vi.fn(),
	listeners: new Map<string, Set<() => void>>(),
}));
vi.mock('@tauri-apps/api/core', () => ({
	isTauri: () => true,
	invoke: native.invoke,
	Channel: class {
		onmessage?: (bytes: number) => void;
	},
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ listen: native.listen }) }));

import {
	desktopTarget,
	initializeDesktop,
	platformFetch,
	desktopUpload,
	desktopLogin,
	desktopHasSession,
	desktopClearSession,
	installDesktopSessionSync,
} from './desktop';

const endpoints = { workerOrigin: 'https://dav.example.com', pagesOrigin: 'https://app.example.com' };
beforeEach(() => {
	vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
	native.invoke.mockReset();
	native.listeners.clear();
	native.listen.mockReset();
	native.listen.mockImplementation(async (event: string, listener: () => void) => {
		const callbacks = native.listeners.get(event) ?? new Set<() => void>();
		callbacks.add(listener);
		native.listeners.set(event, callbacks);
		return () => callbacks.delete(listener);
	});
	native.invoke.mockImplementation(async (command: string) => {
		if (command === 'desktop_status') return { authenticated: false, mica: true, endpoints };
	});
});
afterEach(() => vi.unstubAllGlobals());

it('routes Pages and Worker independently, including a shared reverse proxy origin', () => {
	expect(desktopTarget('https://app.example.com/api/v1/ai', endpoints).service).toBe('pages');
	expect(desktopTarget('https://dav.example.com/api/v1/fs?path=a', endpoints).service).toBe('worker');
	expect(
		desktopTarget('https://dav.example.com/api/v1/notes', { ...endpoints, pagesOrigin: endpoints.workerOrigin })
			.service,
	).toBe('pages');
	for (const url of [
		'https://evil.example/api/v1/fs',
		'https://secret@dav.example.com/api/v1/fs',
		'https://dav.example.com/api/v1/fs#token',
	]) {
		expect(() => desktopTarget(url, endpoints)).toThrow();
	}
});

it('keeps the native session token out of browser storage', async () => {
	await initializeDesktop();
	await desktopLogin('test-user', 'test-password');
	expect(desktopHasSession()).toBe(true);
	expect(localStorage.getItem('r2_session_token')).toBeNull();
	expect(localStorage.setItem).not.toHaveBeenCalled();
	await desktopClearSession();
	expect(desktopHasSession()).toBe(false);
});

function emitSessionCleared(): void {
	for (const listener of native.listeners.get('truespace:session-cleared') ?? []) listener();
}

it('ends a shared native session once when a companion revokes it and releases its event listener', async () => {
	await initializeDesktop();
	await desktopLogin('test-user', 'test-password');
	const ended = vi.fn(() => expect(desktopHasSession()).toBe(false));
	const stop = await installDesktopSessionSync(ended);
	try {
		emitSessionCleared();
		emitSessionCleared();
		expect(desktopHasSession()).toBe(false);
		expect(ended).toHaveBeenCalledTimes(1);
		await desktopLogin('test-user', 'new-password');
		emitSessionCleared();
		expect(ended).toHaveBeenCalledTimes(2);
		stop();
		await desktopLogin('test-user', 'new-password');
		emitSessionCleared();
		expect(desktopHasSession()).toBe(true);
		expect(ended).toHaveBeenCalledTimes(2);
	} finally {
		stop();
		await desktopClearSession();
	}
});

it('ignores native clear notifications during local logout or entry to the local test workspace', async () => {
	await initializeDesktop();
	const ended = vi.fn();
	const stop = await installDesktopSessionSync(ended);
	try {
		emitSessionCleared();
		expect(ended).not.toHaveBeenCalled();
		await desktopLogin('test-user', 'test-password');
		native.invoke.mockImplementation(async (command: string) => {
			if (command === 'desktop_clear_session') emitSessionCleared();
		});
		await desktopClearSession();
		expect(desktopHasSession()).toBe(false);
		expect(ended).not.toHaveBeenCalled();
	} finally {
		stop();
	}
});

it('pulls SSE bytes on demand and preserves split UTF-8 characters', async () => {
	await initializeDesktop();
	const bytes = new TextEncoder().encode('data: {"token":"你好"}\n\n');
	const chunks = [[...bytes.slice(0, 18)], [...bytes.slice(18)], null];
	native.invoke.mockImplementation(async (command: string) => {
		if (command === 'desktop_fetch') return { status: 200, headers: [['Content-Type', 'text/event-stream']] };
		if (command === 'desktop_read') return chunks.shift();
	});
	const response = await platformFetch('https://app.example.com/api/v1/ai', { method: 'POST', body: '{}' });
	expect(native.invoke.mock.calls.some(([command]) => command === 'desktop_read')).toBe(false);
	expect(await response.text()).toBe('data: {"token":"你好"}\n\n');
});

it('cancels before dispatch if the signal changes during native registration', async () => {
	await initializeDesktop();
	const controller = new AbortController();
	native.invoke.mockImplementation(async (command: string) => {
		if (command === 'desktop_prepare') controller.abort();
	});
	await expect(platformFetch('https://dav.example.com/api/v1/fs', { signal: controller.signal })).rejects.toMatchObject(
		{ name: 'AbortError' },
	);
	expect(native.invoke.mock.calls.some(([command]) => command === 'desktop_fetch')).toBe(false);
	expect(native.invoke.mock.calls.some(([command]) => command === 'desktop_cancel')).toBe(true);
});

it('releases the native response when an SSE consumer stops early', async () => {
	await initializeDesktop();
	native.invoke.mockImplementation(async (command: string) => {
		if (command === 'desktop_fetch') return { status: 200, headers: [] };
		if (command === 'desktop_read') return [65];
	});
	const response = await platformFetch('https://app.example.com/api/v1/ai');
	const reader = response.body!.getReader();
	await reader.read();
	await reader.cancel();
	expect(native.invoke.mock.calls.at(-1)?.[0]).toBe('desktop_cancel');
});

it('bounds upload IPC chunks and retains conditional writes', async () => {
	await initializeDesktop();
	const bytes = new Uint8Array(300_000);
	const file = {
		size: bytes.length,
		slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer }),
	} as File;
	const progress = vi.fn();
	await desktopUpload(
		'https://dav.example.com/api/v1/fs/content?path=test',
		file,
		new Headers({ 'If-Match': '"v1"' }),
		progress,
		new AbortController().signal,
	);
	const writes = native.invoke.mock.calls.filter(([command]) => command === 'desktop_write');
	expect(writes.map(([, args]) => args.bytes.length)).toEqual([262144, 37856]);
	const upload = native.invoke.mock.calls.find(([command]) => command === 'desktop_upload');
	expect(upload?.[1].headers).toContainEqual(['if-match', '"v1"']);
	expect(progress).toHaveBeenLastCalledWith(1);
});
