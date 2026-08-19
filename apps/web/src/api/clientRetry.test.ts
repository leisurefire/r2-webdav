import { describe, expect, it } from 'vitest';
import { isTransientHttpStatus, responseRetryDelay } from './client';

describe('API retry policy', () => {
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
});
