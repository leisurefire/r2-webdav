/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { isWindowDragTarget } from './desktopChrome';

afterEach(() => document.body.replaceChildren());

describe('workspace caption hit targets', () => {
	it('drags blank toolbar content but leaves nested buttons, inputs and links usable', () => {
		document.body.innerHTML = `<header class="workspace-top-row"><span id="caption">Files</span><button><svg><path /></svg></button><label><input /></label><a href="#"><span>Folder</span></a><div contenteditable="true">Title</div></header><main>Document</main>`;
		expect(isWindowDragTarget(document.querySelector('header'))).toBe(true);
		expect(isWindowDragTarget(document.querySelector('#caption'))).toBe(true);
		for (const selector of ['path', 'input', 'label', 'a span', '[contenteditable]', 'main']) {
			expect(isWindowDragTarget(document.querySelector(selector)), selector).toBe(false);
		}
	});

	it('keeps custom controls out of sidebar and auxiliary window drag regions', () => {
		document.body.innerHTML = `<div class="sidebar-head"><div role="button"><span>Account</span></div><span data-no-drag>Custom control</span></div><header id="desktop-window-bar">Settings</header>`;
		expect(isWindowDragTarget(document.querySelector('[role="button"] span'))).toBe(false);
		expect(isWindowDragTarget(document.querySelector('[data-no-drag]'))).toBe(false);
		expect(isWindowDragTarget(document.querySelector('#desktop-window-bar'))).toBe(true);
		expect(isWindowDragTarget(document.createTextNode('text'))).toBe(false);
	});
});
