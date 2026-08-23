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
});
