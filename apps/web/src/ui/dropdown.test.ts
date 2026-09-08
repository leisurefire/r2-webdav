/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';
import { enhanceSelect } from './dropdown';

class MockVisualViewport extends EventTarget {
	height = 390;
	width = 844;
	offsetTop = 0;
	offsetLeft = 0;
}

describe('enhanceSelect viewport placement', () => {
	it.each([false, true])('leaves a portalled dropdown through native Tab order (searchable: %s)', (searchable) => {
		document.body.innerHTML =
			'<button id="before">Before</button><select><option>One</option><option>Two</option></select><button id="after">After</button>';
		const handle = enhanceSelect(document.querySelector('select')!, { searchable });
		handle.open();
		const target = document.querySelector<HTMLElement>(
			searchable ? '.custom-select-search-input' : '.custom-select-option',
		)!;
		target.focus();
		const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
		target.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(document.querySelector('.custom-select-trigger')?.getAttribute('aria-expanded')).toBe('false');
		expect(document.activeElement).toBe(document.querySelector('.custom-select-trigger'));
		handle.destroy();
	});
	afterEach(() => {
		document.body.innerHTML = '';
		document.documentElement.removeAttribute('style');
		setLocale('en');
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

	it('carries native labels and the current value onto the enhanced controls', () => {
		document.body.innerHTML = `<label for="language">Language</label><select id="language"><option value="en">English</option><option value="zh">Chinese</option></select>`;
		const select = document.querySelector<HTMLSelectElement>('#language')!;
		const handle = enhanceSelect(select);
		const trigger = document.querySelector<HTMLButtonElement>('.custom-select-trigger')!;
		const menu = document.querySelector<HTMLElement>('.custom-select-menu')!;

		expect(trigger.getAttribute('aria-label')).toBe('Language: English');
		expect(menu.getAttribute('aria-label')).toBe('Language');
		select.value = 'zh';
		select.dispatchEvent(new Event('change'));
		expect(trigger.getAttribute('aria-label')).toBe('Language: Chinese');
		handle.destroy();
	});

	it('resolves aria-labelledby before other native select labels', () => {
		document.body.innerHTML = `<span id="sort-label">Sort order</span><select aria-labelledby="sort-label" aria-label="Ignored label"><option>Newest</option></select>`;
		const select = document.querySelector('select')!;
		const handle = enhanceSelect(select);

		expect(document.querySelector('.custom-select-trigger')?.getAttribute('aria-label')).toBe('Sort order: Newest');
		expect(document.querySelector('.custom-select-menu')?.getAttribute('aria-label')).toBe('Sort order');
		handle.destroy();
	});

	it('localizes the empty search result for Chinese and English', () => {
		const select = document.createElement('select');
		select.innerHTML = '<option>Alpha</option>';
		document.body.append(select);
		const handle = enhanceSelect(select, { searchable: true });
		const search = document.querySelector<HTMLInputElement>('.custom-select-search-input')!;

		setLocale('zh');
		search.value = 'missing';
		search.dispatchEvent(new Event('input'));
		expect(document.querySelector('.custom-select-empty')?.textContent).toBe('没有匹配项');

		setLocale('en');
		search.dispatchEvent(new Event('input'));
		expect(document.querySelector('.custom-select-empty')?.textContent).toBe('No matches');
		handle.destroy();
	});

	it('cancels deferred focus when closed and cannot reopen after destruction', () => {
		const frames = new Map<number, FrameRequestCallback>();
		vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
			frames.set(1, callback);
			return 1;
		});
		vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
		document.body.innerHTML = '<button id="destination">Next</button><select><option>One</option></select>';
		const handle = enhanceSelect(document.querySelector('select')!, { searchable: true });
		handle.open();
		handle.close();
		const destination = document.querySelector<HTMLButtonElement>('#destination')!;
		destination.focus();
		for (const callback of frames.values()) callback(0);
		expect(document.activeElement).toBe(destination);
		expect(frames.size).toBe(0);
		handle.destroy();
		handle.open();
		expect(document.querySelector('.custom-select-menu')).toBeNull();
	});

	it('skips disabled optgroups and filtered options during keyboard navigation', () => {
		document.body.innerHTML =
			'<select><optgroup label="Disabled" disabled><option>Alpha</option></optgroup><option>Beta</option><option>Gamma</option></select>';
		const handle = enhanceSelect(document.querySelector('select')!, { searchable: true });
		handle.open();
		const choices = [...document.querySelectorAll<HTMLButtonElement>('.custom-select-option')];
		expect(choices[0].disabled).toBe(true);
		const search = document.querySelector<HTMLInputElement>('.custom-select-search-input')!;
		search.value = 'Beta';
		search.dispatchEvent(new Event('input'));
		choices[1].focus();
		choices[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
		expect(document.activeElement).toBe(choices[1]);
		handle.destroy();
	});
});
