import { Channel, invoke, isTauri } from '@tauri-apps/api/core';

export const isDesktop = isTauri();
let authenticated = false;
let endpoints: { workerOrigin: string; pagesOrigin: string } | undefined;

export class DesktopError extends Error {
	constructor(
		message: string,
		public readonly status = 0,
	) {
		super(message);
	}
}

export async function desktopInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	try {
		return await invoke<T>(command, args);
	} catch (error) {
		if (error && typeof error === 'object' && 'message' in error) {
			const failure = error as { message: unknown; status?: unknown };
			throw new DesktopError(String(failure.message), typeof failure.status === 'number' ? failure.status : 0);
		}
		throw new DesktopError(String(error));
	}
}

export function desktopHasSession(): boolean {
	return authenticated;
}
export async function desktopLogin(username: string, password: string): Promise<void> {
	await desktopInvoke('desktop_login', { username, password });
	authenticated = true;
}
export async function desktopClearSession(): Promise<void> {
	authenticated = false;
	await desktopInvoke('desktop_clear_session');
}

/** A companion may revoke the shared native session before it can broadcast in JS. */
export async function installDesktopSessionSync(onEnded: () => void): Promise<() => void> {
	if (!isDesktop) return () => {};
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	return getCurrentWindow().listen('truespace:session-cleared', () => {
		// Local logout already marks the cache false. In particular, entering the
		// local test workspace clears native credentials without ending that workspace.
		if (!authenticated) return;
		authenticated = false;
		onEnded();
	});
}

export async function initializeDesktop(): Promise<void> {
	if (!isDesktop) return;
	const status = await desktopInvoke<{
		authenticated: boolean;
		mica: boolean;
		endpoints: { workerOrigin: string; pagesOrigin: string };
	}>('desktop_status');
	authenticated = status.authenticated;
	endpoints = status.endpoints;
	document.documentElement.dataset.desktop = 'true';
	document.documentElement.dataset.material = status.mica ? 'mica' : 'solid';
	const openLink = (event: MouseEvent) => {
		if (event.type === 'auxclick' && event.button !== 1) return;
		const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href]');
		if (!anchor || anchor.hasAttribute('download')) return;
		const url = new URL(anchor.href, location.href);
		if (url.origin === location.origin && !url.pathname.startsWith('/about')) return;
		if (url.origin === location.origin) {
			const external = new URL(url.pathname + url.search + url.hash, status.endpoints.pagesOrigin);
			event.preventDefault();
			void desktopInvoke('desktop_open_url', { url: external.href }).catch(console.error);
		} else if (['https:', 'http:'].includes(url.protocol)) {
			event.preventDefault();
			void desktopInvoke('desktop_open_url', { url: url.href }).catch(console.error);
		}
	};
	document.addEventListener('click', openLink, true);
	document.addEventListener('auxclick', openLink, true);
}

export async function showDesktop(): Promise<void> {
	if (isDesktop) await desktopInvoke('desktop_show');
}

export async function openProductSite(): Promise<void> {
	if (!isDesktop) {
		location.assign('/about/');
		return;
	}
	if (!endpoints) throw new DesktopError('Desktop has not initialized');
	await desktopInvoke('desktop_open_url', { url: new URL('/about/', endpoints.pagesOrigin).href });
}

export async function installDesktopCloseGuard(canClose: () => Promise<boolean>): Promise<void> {
	if (!isDesktop) return;
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	const window = getCurrentWindow();
	let closing = false;
	await window.onCloseRequested(async (event) => {
		event.preventDefault();
		if (closing) return;
		closing = true;
		try {
			if (await canClose()) await window.destroy();
		} finally {
			closing = false;
		}
	});
}

/** Resolves only the two build-configured services; no arbitrary credentialed URLs. */
export function desktopTarget(
	url: string,
	configured: { workerOrigin: string; pagesOrigin: string },
): { service: string; path: string } {
	const parsed = new URL(url);
	if (parsed.username || parsed.password || parsed.hash || !parsed.pathname.startsWith('/api/v1/')) {
		throw new DesktopError('Invalid desktop API URL', 400);
	}
	const pages = /^\/api\/v1\/(notes|ai)(\/|$)/.test(parsed.pathname);
	const service =
		pages && parsed.origin === new URL(configured.pagesOrigin).origin
			? 'pages'
			: !pages && parsed.origin === new URL(configured.workerOrigin).origin
				? 'worker'
				: null;
	if (!service) throw new DesktopError('Unknown desktop service', 403);
	return { service, path: parsed.pathname + parsed.search };
}

function requestTarget(url: string) {
	if (!endpoints) throw new DesktopError('Desktop has not initialized');
	return desktopTarget(url, endpoints);
}

function cancel(id: string): Promise<void> {
	return desktopInvoke('desktop_cancel', { id });
}

/** Pull one bounded native chunk at a time, keeping SSE and preview backpressure intact. */
export async function platformFetch(url: string, init: RequestInit = {}): Promise<Response> {
	if (!isDesktop) return fetch(url, init);
	const target = requestTarget(url);
	if (init.body != null && typeof init.body !== 'string') throw new TypeError('Desktop API bodies must be strings');
	const id = crypto.randomUUID();
	const signal = init.signal;
	if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	let finished = false;
	const cleanup = () => {
		finished = true;
		signal?.removeEventListener('abort', abort);
	};
	const abort = () => {
		if (finished) return;
		cleanup();
		controller?.error(new DOMException('Request aborted', 'AbortError'));
		void cancel(id).catch(() => {});
	};
	signal?.addEventListener('abort', abort, { once: true });
	try {
		await desktopInvoke('desktop_prepare', { id });
		if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
		const head = await desktopInvoke<{ status: number; headers: [string, string][] }>('desktop_fetch', {
			request: {
				id,
				...target,
				method: init.method ?? 'GET',
				headers: [...new Headers(init.headers)],
				body: init.body ?? null,
			},
		});
		if (signal?.aborted) {
			await cancel(id);
			throw new DOMException('Request aborted', 'AbortError');
		}
		if ([204, 205, 304].includes(head.status) || init.method === 'HEAD') {
			cleanup();
			await cancel(id);
			return new Response(null, head);
		}
		const stream = new ReadableStream<Uint8Array>(
			{
				start(value) {
					controller = value;
				},
				async pull(value) {
					if (finished) return;
					try {
						const chunk = await desktopInvoke<number[] | null>('desktop_read', { id });
						if (finished) return;
						if (chunk === null) {
							cleanup();
							value.close();
						} else value.enqueue(new Uint8Array(chunk));
					} catch (error) {
						if (!finished) {
							cleanup();
							value.error(error);
						}
						await cancel(id).catch(() => {});
					}
				},
				async cancel() {
					cleanup();
					await cancel(id);
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(stream, head);
	} catch (error) {
		cleanup();
		await cancel(id).catch(() => {});
		throw error;
	}
}

export async function desktopUpload(
	url: string,
	file: File,
	headers: Headers,
	onProgress: (value: number) => void,
	signal: AbortSignal,
): Promise<void> {
	const { path } = requestTarget(url);
	const id = crypto.randomUUID();
	const abort = () => {
		void cancel(id).catch(() => {});
	};
	const check = () => {
		if (signal.aborted) throw new DOMException('Upload aborted', 'AbortError');
	};
	signal.addEventListener('abort', abort, { once: true });
	try {
		check();
		await desktopInvoke('desktop_stage', { id, size: file.size });
		// Browser file inputs remain shared. Stage bounded chunks instead of a whole-file IPC allocation.
		for (let offset = 0; offset < file.size; offset += 256 * 1024) {
			check();
			const chunk = await file.slice(offset, offset + 256 * 1024).arrayBuffer();
			check();
			await desktopInvoke('desktop_write', { id, bytes: [...new Uint8Array(chunk)] });
		}
		check();
		const progress = new Channel<number>();
		progress.onmessage = (bytes) => {
			if (!signal.aborted) onProgress(file.size ? Math.min(0.99, bytes / file.size) : 0);
		};
		await desktopInvoke('desktop_upload', { id, path, headers: [...headers], progress });
		check();
		onProgress(1);
	} finally {
		signal.removeEventListener('abort', abort);
		await cancel(id).catch(() => {});
	}
}

export async function desktopDownload(url: string, name: string, signal: AbortSignal): Promise<void> {
	const { path } = requestTarget(url);
	const id = crypto.randomUUID();
	const abort = () => {
		void cancel(id).catch(() => {});
	};
	if (signal.aborted) throw new DOMException('Download aborted', 'AbortError');
	signal.addEventListener('abort', abort, { once: true });
	try {
		await desktopInvoke('desktop_prepare', { id });
		if (signal.aborted) throw new DOMException('Download aborted', 'AbortError');
		await desktopInvoke('desktop_download', { id, path, name });
	} finally {
		signal.removeEventListener('abort', abort);
		await cancel(id).catch(() => {});
	}
}
