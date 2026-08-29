import { describe, expect, it } from 'vitest';
import { createStreamRenderBatch } from './streamRenderBatch';

describe('stream render batching', () => {
	it('coalesces many token updates and flushes the complete value', () => {
		const callbacks = new Map<number, FrameRequestCallback>();
		let nextHandle = 0;
		const rendered: string[] = [];
		const batch = createStreamRenderBatch(
			(value) => rendered.push(value),
			(callback) => {
				const handle = ++nextHandle;
				callbacks.set(handle, callback);
				return handle;
			},
			(handle) => callbacks.delete(handle),
		);
		let answer = '';
		for (let index = 0; index < 100; index += 1) {
			answer += String(index % 10);
			batch.update(answer);
		}
		expect(callbacks.size).toBe(1);
		const [scheduledHandle, scheduledCallback] = callbacks.entries().next().value!;
		callbacks.delete(scheduledHandle);
		scheduledCallback(0);
		expect(rendered).toEqual([answer]);
		batch.update(`${answer}!`);
		batch.flush();
		expect(rendered).toEqual([answer, `${answer}!`]);
		expect(callbacks.size).toBe(0);
	});

	it('treats scheduler handle zero as an active scheduled update', () => {
		let scheduled = 0;
		const batch = createStreamRenderBatch(
			() => {},
			() => {
				scheduled += 1;
				return 0;
			},
			() => {},
		);
		batch.update('a');
		batch.update('ab');
		expect(scheduled).toBe(1);
	});
});
