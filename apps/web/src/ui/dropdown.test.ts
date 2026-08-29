/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { enhanceSelect } from './dropdown';

class MockVisualViewport extends EventTarget {
	height = 390;
	width = 844;
	offsetTop = 0;
	offsetLeft = 0;
}

describe('enhanceSelect viewport placement', () => {
	afterEach(() => {
		document.body.innerHTML = '';
		document.documentElement.removeAttribute('style');
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('keeps a fixed menu inside display cutouts and the visual viewport', () => {
		const viewport = new MockVisualViewport();
		Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: 844 });
		Object.defineProperty(window, 'innerHeight', { configurable: true, value: 390 });
		vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
			callback(0);
			return 1;
		});
		document.documentElement.style.setProperty('--safe-area-top', '10px');
		document.documentElement.style.setProperty('--safe-area-right', '47px');
		document.documentElement.style.setProperty('--safe-area-bottom', '20px');
		document.documentElement.style.setProperty('--safe-area-left', '47px');

		const select = document.createElement('select');
		select.innerHTML = '<option>One</option><option>Two</option>';
		document.body.append(select);
		const anchor = document.createElement('div');
		anchor.getBoundingClientRect = () =>
			({ left: 760, right: 820, top: 100, bottom: 144, width: 60, height: 44, x: 760, y: 100, toJSON() {} }) as DOMRect;
		const handle = enhanceSelect(select, { getAnchor: () => anchor, menuMinWidth: 180 });
		handle.open();

		const menu = document.querySelector<HTMLElement>('.custom-select-menu')!;
		expect(menu.style.left).toBe('609px');
		expect(menu.style.width).toBe('180px');
		expect(menu.style.top).toBe('82px');

		viewport.height = 250;
		viewport.dispatchEvent(new Event('resize'));
		expect(menu.style.top).toBe('18px');
		expect(menu.style.maxHeight).toBe('204px');
		handle.destroy();
	});

	it('restores the native select completely and supports repeated destroy calls', () => {
		const before = document.createElement('span');
		const select = document.createElement('select');
		select.tabIndex = 3;
		select.innerHTML = '<option>One</option>';
		const after = document.createElement('span');
		document.body.append(before, select, after);

		const handle = enhanceSelect(select);
		expect(select.parentElement?.classList.contains('custom-select')).toBe(true);
		expect(select.tabIndex).toBe(-1);
		handle.destroy();
		handle.destroy();

		expect([...document.body.children]).toEqual([before, select, after]);
		expect(select.classList.contains('custom-select-native')).toBe(false);
		expect(select.tabIndex).toBe(3);
		expect(document.querySelector('.custom-select, .custom-select-menu')).toBeNull();
		expect((select as HTMLSelectElement & { __customSelect?: unknown }).__customSelect).toBeUndefined();
	});
});
