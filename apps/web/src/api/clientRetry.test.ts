/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	api,
	extractSseFrames,
	isTransientHttpStatus,
	listenForSessionLifecycle,
	readBoundedResponseBlob,
	readBoundedJsonResponse,
	responseRetryDelay,
	serializeAiRequest,
	sseFrameData,
} from './client';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('API retry policy', () => {
	it('preserves non-JSON client errors without retrying them as gateway errors', async () => {
		const fetchResponse = vi.fn(async () => new Response('<html>Missing</html>', { status: 404 }));
		vi.stubGlobal('fetch', fetchResponse);
		await expect(api.devices()).rejects.toMatchObject({ status: 404 });
		expect(fetchResponse).toHaveBeenCalledOnce();
	});

	it('cancels Retry-After waits on session changes and releases their timers', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('BroadcastChannel', undefined);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({ ok: false, error: { message: 'busy' } }, { status: 503, headers: { 'Retry-After': '10' } }),
			),
		);
		const stop = listenForSessionLifecycle({ ended: vi.fn() });
		try {
			const pending = api.devices();
			const rejected = expect(pending).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
			await vi.advanceTimersByTimeAsync(1);
			expect(vi.getTimerCount()).toBe(2);
			window.dispatchEvent(
				new StorageEvent('storage', {
					key: 'r2_session_token',
					oldValue: 'old-session',
					newValue: null,
				}),
			);
			await rejected;
			expect(fetch).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			stop();
		}
	});

	it('retries only temporary HTTP failures for safe requests', () => {
		expect(isTransientHttpStatus(429)).toBe(true);
		expect(isTransientHttpStatus(503)).toBe(true);
		expect(isTransientHttpStatus(409)).toBe(false);
		expect(isTransientHttpStatus(401)).toBe(false);
	});

	it('honors bounded Retry-After seconds and dates', () => {
		expect(responseRetryDelay(new Headers({ 'Retry-After': '2' }), 350, 0)).toBe(2_000);
		expect(responseRetryDelay(new Headers({ 'Retry-After': '120' }), 350, 0)).toBe(10_000);
		expect(responseRetryDelay(new Headers({ 'Retry-After': 'Thu, 01 Jan 1970 00:00:03 GMT' }), 350, 1_000)).toBe(2_000);
		expect(responseRetryDelay(new Headers(), 350, 0)).toBe(350);
	});

	it('cancels immediately while waiting for Retry-After', async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValue(
					Response.json(
						{ ok: false, error: { code: 'TEMPORARY', message: 'busy' } },
						{ status: 503, headers: { 'Retry-After': '10' } },
					),
				),
		);
		const controller = new AbortController();
		const pending = api.events('calendar', '2026-08-01', '2026-09-01', controller.signal);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		controller.abort();
		await expect(pending).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
		expect(fetch).toHaveBeenCalledOnce();
	});
});

describe('bounded response buffering', () => {
	it('keeps timeout and session cancellation attached while a JSON body streams', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('BroadcastChannel', undefined);
		const fetchBody = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			let bodyController!: ReadableStreamDefaultController<Uint8Array>;
			const body = new ReadableStream<Uint8Array>({ start: (controller) => (bodyController = controller) });
			init?.signal?.addEventListener('abort', () => bodyController.error(new DOMException('Aborted', 'AbortError')));
			return new Response(body, { status: 200 });
		});
		vi.stubGlobal('fetch', fetchBody);
		const timedOut = api.devices();
		const timedOutExpectation = expect(timedOut).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
		await vi.waitFor(() => expect(fetchBody).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(25_001);
		await timedOutExpectation;

		vi.useRealTimers();
		fetchBody.mockClear();
		const stop = listenForSessionLifecycle({ started: vi.fn() });
		const stale = api.devices();
		const staleExpectation = expect(stale).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
		await vi.waitFor(() => expect(fetchBody).toHaveBeenCalledOnce());
		const event = new Event('storage');
		Object.defineProperties(event, {
			key: { value: 'r2_session_token' },
			oldValue: { value: 'old' },
			newValue: { value: 'new' },
		});
		window.dispatchEvent(event);
		await staleExpectation;
		stop();
	});

	it('rejects declared and chunked JSON responses beyond the byte budget', async () => {
		await expect(
			readBoundedJsonResponse(new Response('{}', { headers: { 'Content-Length': '20' } }), 10),
		).rejects.toMatchObject({ status: 502 });
		const streamed = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"value":"'));
					controller.enqueue(new TextEncoder().encode('too large"}'));
					controller.close();
				},
			}),
		);
		await expect(readBoundedJsonResponse(streamed, 10)).rejects.toMatchObject({ status: 502 });
	});
	it('rejects declared and streamed bodies beyond the byte budget', async () => {
		await expect(
			readBoundedResponseBlob(new Response('12345', { headers: { 'Content-Length': '5' } }), 4),
		).rejects.toMatchObject({ status: 413 });
		const streamed = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('123'));
					controller.enqueue(new TextEncoder().encode('45'));
					controller.close();
				},
			}),
		);
		await expect(readBoundedResponseBlob(streamed, 4)).rejects.toMatchObject({ status: 413 });
	});

	it('returns an exact Blob when the stream stays within budget', async () => {
		const blob = await readBoundedResponseBlob(new Response('safe', { headers: { 'Content-Type': 'text/plain' } }), 4);
		expect(await blob.text()).toBe('safe');
		expect(blob.type).toBe('text/plain');
	});

	it('rejects invalid budgets and preserves the 413 error when cancellation fails', async () => {
		await expect(readBoundedResponseBlob(new Response('safe'), 0)).rejects.toThrow(TypeError);
		const response = new Response(
			new ReadableStream<Uint8Array>({
				cancel() {
					throw new Error('cancel failed');
				},
			}),
			{ headers: { 'Content-Length': '5' } },
		);
		await expect(readBoundedResponseBlob(response, 4)).rejects.toMatchObject({ status: 413 });
	});
});

describe('incremental SSE framing', () => {
	it('propagates consumer errors and cancels the upstream stream', async () => {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
			},
			cancel,
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(body)),
		);
		const failure = new Error('Editor disposed');
		await expect(
			api.ai({ model: 'model', action: 'chat', text: 'test' }, () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('ignores non-text provider deltas without corrupting the output budget', async () => {
		const frames = [
			null,
			{ choices: [{ delta: { content: { text: 'invalid' } } }] },
			{ choices: [{ delta: { content: 'safe' } }] },
		];
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'),
			),
		);
		const onToken = vi.fn();
		await api.ai({ model: 'model', action: 'chat', text: 'test' }, onToken);
		expect(onToken.mock.calls).toEqual([['safe']]);
	});

	it('recognizes CRLF boundaries split across chunks and joins data fields', () => {
		const partial = extractSseFrames('event: message\r\ndata: {"a":1}\r');
		expect(partial.frames).toEqual([]);
		const complete = extractSseFrames(`${partial.remainder}\n\r\ndata: first\ndata: second\n\n`);
		expect(complete.frames).toHaveLength(2);
		expect(sseFrameData(complete.frames[0]!)).toBe('{"a":1}');
		expect(sseFrameData(complete.frames[1]!)).toBe('first\nsecond');
		expect(complete.remainder).toBe('');
	});

	it('flushes a final event without a trailing blank line', () => {
		const result = extractSseFrames('data: [DONE]\r\n', true);
		expect(result.remainder).toBe('');
		expect(sseFrameData(result.frames[0]!)).toBe('[DONE]');
	});
});

describe('AI request bounds', () => {
	it('rejects oversized text, context, and encoded request bodies before fetch', () => {
		const base = { model: 'model', action: 'chat' as const, text: 'question' };
		expect(() => serializeAiRequest({ ...base, text: 'x'.repeat(120_001) })).toThrow(/120000-character/);
		expect(() => serializeAiRequest({ ...base, context: 'x'.repeat(100_001) })).toThrow(/100000-character/);
		expect(() => serializeAiRequest({ ...base, text: '界'.repeat(120_000), context: '界'.repeat(20_000) })).toThrow(
			/request-size/,
		);
		expect(JSON.parse(serializeAiRequest({ ...base, context: 'bounded' }))).toMatchObject(base);
	});
});
