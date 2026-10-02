import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	cancelBody,
	cookieMutationAllowed,
	validFilePathSegment,
	getRequestToken,
	requestOriginAllowed,
	isSessionToken,
	isUuid,
	mapConcurrent,
	normalizeBookmarkHub,
	readJsonBody,
	readTextBody,
} from '../src/index.ts';

it('uses the same decoded file-name byte and traversal limits for DAV and the UI', () => {
	for (const value of ['', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\u0080b', 'a'.repeat(256), '文'.repeat(86)]) {
		assert.equal(validFilePathSegment(value), false, JSON.stringify(value));
	}
	for (const value of ['a'.repeat(255), '文'.repeat(85), 'report %.txt', 'file with spaces']) {
		assert.equal(validFilePathSegment(value), true, value);
	}
});

describe('shared authentication boundary', () => {
	const token = `123e4567-e89b-42d3-a456-426614174000.${'a'.repeat(43)}`;
	const request = (method, headers) => new Request('https://dav.example.test/resource', { method, headers });
	it('never falls back to cookies after an explicit malformed Bearer credential', () => {
		assert.equal(getRequestToken(request('GET', { Cookie: `r2_session=${token}` })), token);
		assert.equal(
			getRequestToken(request('GET', { Cookie: `r2_session=${token}`, Authorization: 'Bearer invalid' })),
			null,
		);
		assert.equal(getRequestToken(request('GET', { Cookie: 'r2_session=%E0%A4%A' })), null);
	});
	it('requires an exact trusted origin for cookie writes across JSON and DAV methods', () => {
		const allowed = new Set(['https://app.example.test']);
		for (const method of [
			'POST',
			'PUT',
			'PATCH',
			'DELETE',
			'MKCOL',
			'MKCALENDAR',
			'COPY',
			'MOVE',
			'LOCK',
			'UNLOCK',
			'PROPPATCH',
		]) {
			for (const Origin of [
				undefined,
				'null',
				'https://evil.example.test',
				'https://app.example.test.evil.test',
				'https://app.example.test/path',
			]) {
				assert.equal(
					cookieMutationAllowed(
						request(method, { Cookie: `r2_session=${token}`, ...(Origin ? { Origin } : {}) }),
						allowed,
					),
					false,
				);
			}
			for (const Origin of ['https://dav.example.test', 'https://app.example.test']) {
				assert.equal(cookieMutationAllowed(request(method, { Cookie: `r2_session=${token}`, Origin }), allowed), true);
			}
		}
	});
	it('uses case-insensitive Bearer credentials without falling back to ambient cookies', () => {
		for (const scheme of ['Bearer', 'bearer', 'BEARER', 'bEaReR']) {
			for (const value of [scheme, `${scheme} invalid`, `${scheme}\t${token}`]) {
				assert.equal(getRequestToken(request('POST', { Cookie: `r2_session=${token}`, Authorization: value })), null);
			}
			const explicit = request('POST', { Cookie: 'r2_session=invalid', Authorization: `${scheme}  ${token}` });
			assert.equal(getRequestToken(explicit), token);
			assert.equal(cookieMutationAllowed(explicit), true);
		}
	});
	it('preserves native DAV, read-only discovery and explicit Bearer access', () => {
		assert.equal(cookieMutationAllowed(request('PUT', { Authorization: 'Basic credentials' })), true);
		assert.equal(
			cookieMutationAllowed(request('PUT', { Cookie: `r2_session=${token}`, Authorization: `Bearer ${token}` })),
			true,
		);
		for (const method of ['GET', 'HEAD', 'OPTIONS', 'PROPFIND', 'REPORT']) {
			assert.equal(cookieMutationAllowed(request(method, { Cookie: `r2_session=${token}` })), true);
		}
		assert.equal(requestOriginAllowed(request('POST', { Origin: 'https://user@dav.example.test' })), false);
	});
});

function bodySource(chunks, headers = new Headers(), hooks = {}) {
	const body = new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
		cancel(reason) {
			hooks.cancel?.(reason);
		},
	});
	return { body, headers };
}

describe('shared validators', () => {
	it('accepts only RFC-compatible UUIDs and session tokens', () => {
		const id = '123e4567-e89b-42d3-a456-426614174000';
		assert.equal(isUuid(id), true);
		assert.equal(isUuid('123e4567-e89b-02d3-a456-426614174000'), false);
		assert.equal(isSessionToken(`${id}.${'a'.repeat(43)}`), true);
		assert.equal(isSessionToken(`${id}.${'a'.repeat(42)}`), false);
		assert.equal(isSessionToken(`${id}.${'a'.repeat(43)}.extra`), false);
	});

	it('normalizes bounded bookmark trees without retaining input objects', () => {
		const input = {
			version: '1',
			uniqueId: 'hub',
			nodes: [{ id: 'one', title: 'One', dateModified: 1, children: [] }],
		};
		const normalized = normalizeBookmarkHub(input);
		assert.deepEqual(normalized, input);
		assert.notEqual(normalized, input);
		assert.notEqual(normalized?.nodes, input.nodes);
		assert.equal(normalizeBookmarkHub({ version: '1', nodes: [{ id: 'bad', title: 'Bad', dateModified: NaN }] }), null);
	});
});

describe('mapConcurrent', () => {
	it('honors the ceiling and preserves input order', async () => {
		let active = 0;
		let peak = 0;
		const values = await mapConcurrent([3, 2, 1, 0], 2, async (value) => {
			active += 1;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, value));
			active -= 1;
			return value * 2;
		});
		assert.deepEqual(values, [6, 4, 2, 0]);
		assert.equal(peak, 2);
	});

	it('rejects invalid concurrency instead of returning a sparse result', async () => {
		for (const concurrency of [0, -1, 1.5, NaN, Infinity]) {
			await assert.rejects(() => mapConcurrent([1], concurrency, async (value) => value), RangeError);
		}
		await assert.rejects(() => mapConcurrent([], NaN, async (value) => value), RangeError);
	});

	it('propagates worker failures', async () => {
		await assert.rejects(
			() =>
				mapConcurrent([1, 2], 1, async (value) => (value === 2 ? Promise.reject(new Error('worker failed')) : value)),
			/worker failed/,
		);
	});

	it('stops scheduling after the first failure and waits for started work', async () => {
		const started = [];
		let active = 0;
		let signalInFlightStarted;
		const inFlightStarted = new Promise((resolve) => {
			signalInFlightStarted = resolve;
		});
		let releaseInFlight;
		const inFlightGate = new Promise((resolve) => {
			releaseInFlight = resolve;
		});

		const work = mapConcurrent([0, 1, 2, 3], 2, async (_value, index) => {
			started.push(index);
			active += 1;
			if (index === 0) {
				await inFlightStarted;
				active -= 1;
				throw new Error('stop');
			}
			if (index === 1) {
				signalInFlightStarted();
				await inFlightGate;
				active -= 1;
				return index;
			}
			active -= 1;
			return index;
		});
		let settled = false;
		void work.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		await inFlightStarted;
		await Promise.resolve();
		try {
			assert.equal(settled, false);
			assert.deepEqual(started, [0, 1]);
		} finally {
			releaseInFlight();
		}
		await assert.rejects(work, /stop/);
		assert.equal(active, 0);
		assert.deepEqual(started, [0, 1]);
	});
});

describe('request body readers', () => {
	it('keeps stream cleanup best effort when cancellation fails or a reader holds the lock', async () => {
		await cancelBody(null);
		await cancelBody(undefined);
		let cancelled = false;
		await cancelBody(
			new ReadableStream({
				cancel() {
					cancelled = true;
					throw new Error('cleanup failed');
				},
			}),
		);
		assert.equal(cancelled, true);
		const body = new ReadableStream();
		const reader = body.getReader();
		await cancelBody(body);
		assert.equal(body.locked, true);
		await reader.cancel();
		reader.releaseLock();
	});
	it('decodes multibyte UTF-8 split across chunks', async () => {
		const bytes = new TextEncoder().encode('A你B');
		const source = bodySource([bytes.slice(0, 2), bytes.slice(2, 3), bytes.slice(3)]);
		assert.deepEqual(await readTextBody(source, bytes.byteLength), { ok: true, value: 'A你B' });
		assert.equal(source.body.locked, false);
	});

	it('rejects malformed UTF-8 split across chunks and cancels unread input', async () => {
		let cancelled = false;
		const chunks = [new Uint8Array([0xe2]), new Uint8Array([0x28]), new Uint8Array([0xa1])];
		const body = new ReadableStream({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk) controller.enqueue(chunk);
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		assert.deepEqual(await readTextBody({ body, headers: new Headers() }, 10), {
			ok: false,
			tooLarge: false,
		});
		assert.equal(cancelled, true);
		assert.equal(body.locked, false);
	});

	it('rejects an incomplete UTF-8 sequence at the end of the stream', async () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([0xf0, 0x9f, 0x98]));
				controller.close();
			},
		});
		assert.deepEqual(await readTextBody({ body, headers: new Headers() }, 3), {
			ok: false,
			tooLarge: false,
		});
		assert.equal(body.locked, false);
	});

	it('does not trust Content-Length to enforce the actual stream limit', async () => {
		let cancelled = false;
		const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
		const body = new ReadableStream({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk) controller.enqueue(chunk);
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const source = { body, headers: new Headers({ 'Content-Length': '1' }) };
		assert.deepEqual(await readTextBody(source, 3), { ok: false, tooLarge: true });
		assert.equal(cancelled, true);
		assert.equal(source.body.locked, false);
	});

	it('classifies malformed and oversized Content-Length values', async () => {
		for (const value of ['', '-1', '+1', '1.5', '1e3', 'not-a-number']) {
			const source = { body: null, headers: new Headers({ 'Content-Length': value }) };
			assert.deepEqual(await readTextBody(source, 10), { ok: false, tooLarge: false });
		}
		assert.deepEqual(
			await readTextBody({ body: null, headers: new Headers({ 'Content-Length': '9007199254740992' }) }, 10),
			{ ok: false, tooLarge: true },
		);
		assert.deepEqual(await readTextBody({ body: null, headers: new Headers({ 'Content-Length': '11' }) }, 10), {
			ok: false,
			tooLarge: true,
		});
	});

	it('cancels bodies rejected during Content-Length preflight', async () => {
		for (const [value, tooLarge] of [
			['not-a-number', false],
			['9007199254740992', true],
			['11', true],
		]) {
			let cancelled = false;
			const body = new ReadableStream({
				pull() {},
				cancel() {
					cancelled = true;
				},
			});
			assert.deepEqual(await readTextBody({ body, headers: new Headers({ 'Content-Length': value }) }, 10), {
				ok: false,
				tooLarge,
			});
			assert.equal(cancelled, true);
			assert.equal(body.locked, false);
		}
	});

	it('preserves preflight classification when a locked body cannot be cancelled', async () => {
		const body = new ReadableStream({ pull() {} });
		const reader = body.getReader();
		try {
			assert.deepEqual(await readTextBody({ body, headers: new Headers({ 'Content-Length': 'invalid' }) }, 10), {
				ok: false,
				tooLarge: false,
			});
		} finally {
			await reader.cancel();
			reader.releaseLock();
		}
	});

	it('rejects invalid limits and releases a reader after stream failure', async () => {
		const empty = { body: null, headers: new Headers() };
		for (const limit of [-1, 1.5, NaN, Infinity]) {
			await assert.rejects(() => readTextBody(empty, limit), RangeError);
		}

		const body = new ReadableStream({
			pull(controller) {
				controller.error(new Error('stream failed'));
			},
		});
		await assert.rejects(() => readTextBody({ body, headers: new Headers() }, 10), /stream failed/);
		assert.equal(body.locked, false);
	});

	it('distinguishes valid JSON from malformed JSON', async () => {
		const valid = bodySource([new TextEncoder().encode('{"ok":true}')]);
		assert.deepEqual(await readJsonBody(valid, 32), { ok: true, value: { ok: true } });
		const invalid = bodySource([new TextEncoder().encode('{')]);
		assert.deepEqual(await readJsonBody(invalid, 32), { ok: false, tooLarge: false });
	});
});
