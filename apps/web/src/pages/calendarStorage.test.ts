/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it('loads and maintains calendar caches when browser storage is unavailable', async () => {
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
	document.body.innerHTML = '<div id="app"></div>';

	const { hydrateCalendarCache, localDateKey, persistCalendarCache } = await import('./calendar');
	expect(localDateKey(new Date(2026, 7, 20))).toBe('2026-08-20');
	expect(() => hydrateCalendarCache()).not.toThrow();
	expect(() => persistCalendarCache()).not.toThrow();
});
