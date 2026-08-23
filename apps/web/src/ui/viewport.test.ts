/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installViewportSync } from './viewport';

class MockVisualViewport extends EventTarget {
	height = 700;
	width = 390;
	offsetTop = 0;
	offsetLeft = 0;
}

describe('installViewportSync', () => {
	afterEach(() => {
		document.body.innerHTML = '';
		document.documentElement.classList.remove('has-virtual-keyboard');
		document.documentElement.removeAttribute('style');
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('publishes the visual viewport and detects an on-screen keyboard while editing', () => {
		const viewport = new MockVisualViewport();
		Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
		Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
		Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 700 });
		let scheduled: FrameRequestCallback | undefined;
		vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
			scheduled = callback;
			return 1;
		});
		vi.stubGlobal('cancelAnimationFrame', vi.fn());

		const cleanup = installViewportSync();
		expect(document.documentElement.style.getPropertyValue('--visual-viewport-height')).toBe('700px');
		expect(document.documentElement.style.getPropertyValue('--visual-viewport-width')).toBe('390px');

		const input = document.createElement('input');
		document.body.append(input);
		input.focus();
		viewport.height = 390;
		viewport.dispatchEvent(new Event('resize'));
		scheduled?.(0);

		expect(document.documentElement.classList.contains('has-virtual-keyboard')).toBe(true);
		expect(document.documentElement.style.getPropertyValue('--keyboard-inset')).toBe('310px');
		cleanup();
	});
});
