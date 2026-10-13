// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest';
import { mountPopupMenu } from './desktopPopupMenu';
import { sanitizeMenuMarkup } from './desktopMenuMarkup';
import type { MenuPopupRequest } from './desktopPopupTypes';

let dispose = () => {};
afterEach(() => {
	dispose();
	document.body.replaceChildren();
});

function popup(markup: string, focus: MenuPopupRequest['focus'] = 'first') {
	const host = document.createElement('main');
	document.body.append(host);
	const finish = vi.fn();
	const renderer = mountPopupMenu(
		host,
		{ requestId: 'test', kind: 'menu', theme: 'light', locale: 'en', minWidth: 220, label: 'Actions', markup, focus },
		finish,
	);
	dispose = renderer.dispose;
	return { host, finish, renderer };
}

function key(value: string, shiftKey = false) {
	document.activeElement?.dispatchEvent(
		new KeyboardEvent('keydown', { key: value, shiftKey, bubbles: true, cancelable: true }),
	);
}

it('preserves the shared menu labels, Lucide SVGs, font cards and checked state', () => {
	const { host, renderer, finish } = popup(`<div class="action-menu-popover note-more-popover">
		<div class="note-font-card"><button class="note-font-choice" role="menuitemradio" aria-checked="true" data-popup-action="1"><span class="note-font-preview note-font-preview-serif">Aa</span><span>Serif</span></button></div>
		<button class="danger" role="menuitem" data-popup-action="2"><svg viewBox="0 0 24 24" stroke="currentColor"><path d="M1 1L2 2"></path></svg><span>Delete</span></button></div>`);
	expect(host.querySelector('.note-font-card')?.textContent).toBe('AaSerif');
	expect(host.querySelector('svg path')?.getAttribute('d')).toBe('M1 1L2 2');
	expect(host.querySelector('.danger')?.textContent).toBe('Delete');
	renderer.focus();
	expect(document.activeElement?.getAttribute('data-popup-action')).toBe('1');
	key('ArrowDown');
	key('Enter');
	expect(finish).toHaveBeenCalledExactlyOnceWith({ reason: 'action', actionId: 2 });
});

it('removes executable markup, remote resources and business attributes while retaining known provider masks', () => {
	const fragment =
		sanitizeMenuMarkup(`<div id="owner" onclick="alert(1)" data-session-token="secret"><script>alert(1)</script><iframe src="https://example.com"></iframe><a href="javascript:alert(1)">unsafe link</a>
		<button role="menuitem" data-popup-action="1" data-delete-note="note-id" style="background:url(https://example.com/track)">Safe</button>
		<svg><path d="M0 0" fill="url(https://example.com/image)"></path><image href="https://example.com/image"></image><use href="https://example.com/image"></use></svg>
		<span class="ai-provider-logo" style="--ai-provider-logo:url('/ai-providers/openai.svg');background:red"></span>
		<span class="ai-provider-logo bad" style="--ai-provider-logo:url('https://example.com/remote.svg')"></span>
		<input type="password" value="secret"><input type="search" class="custom-select-search-input" placeholder="Search models…"></div>`);
	const host = document.createElement('div');
	host.append(fragment);
	expect(host.querySelector('script, iframe, a, image, use, input[type="password"]')).toBeNull();
	expect(host.innerHTML).not.toMatch(/onclick|data-session|data-delete|https:|javascript:|background/);
	expect(host.querySelector('button')?.textContent).toBe('Safe');
	expect(host.querySelector<HTMLElement>('.ai-provider-logo')?.style.getPropertyValue('--ai-provider-logo')).toContain(
		'/ai-providers/openai.svg',
	);
	expect(host.querySelector('.bad')?.hasAttribute('style')).toBe(false);
	expect(host.querySelector('input')?.getAttribute('placeholder')).toBe('Search models…');
});

it('skips disabled and hidden actions with first/last and arrow keyboard navigation', () => {
	const { renderer, finish } = popup(
		`<div><button data-popup-action="1" role="menuitem" disabled>Disabled</button><button data-popup-action="2" role="menuitem" hidden>Hidden</button><button data-popup-action="3" role="menuitem">First</button><button data-popup-action="4" role="menuitem">Last</button></div>`,
		'last',
	);
	renderer.focus();
	expect(document.activeElement?.textContent).toBe('Last');
	key('ArrowDown');
	expect(document.activeElement?.textContent).toBe('First');
	key('Escape');
	expect(finish).toHaveBeenCalledExactlyOnceWith({ reason: 'dismiss', actionId: null });
});

const selectMarkup = `<div class="ui-menu-popover custom-select-menu"><div class="custom-select-search"><input type="search" class="custom-select-search-input" placeholder="Search"></div><div class="custom-select-options">
	<div class="custom-select-group-label" data-group="provider">Provider</div>
	<div class="custom-select-row" data-group="provider" data-search-text="alpha provider"><button class="custom-select-option" role="option" aria-selected="true" data-popup-action="1"><span>Alpha</span></button><button class="custom-select-action" data-popup-action="2" aria-label="Remove Alpha">×</button></div>
	<div class="custom-select-row" data-group="provider" data-search-text="beta provider"><button class="custom-select-option" role="option" aria-selected="false" data-popup-action="3"><span>Beta</span></button></div></div></div>`;

it('searches the same option rows and groups, keeps the search cursor, and announces no matches', () => {
	const { renderer, host, finish } = popup(selectMarkup, 'search');
	renderer.focus();
	const search = host.querySelector<HTMLInputElement>('input')!;
	expect(document.activeElement).toBe(search);
	search.value = 'beta';
	search.dispatchEvent(new Event('input'));
	expect(host.querySelector<HTMLElement>('[data-search-text="alpha provider"]')?.hidden).toBe(true);
	expect(host.querySelector<HTMLElement>('.custom-select-group-label')?.hidden).toBe(false);
	key('ArrowDown');
	expect(document.activeElement?.textContent).toBe('Beta');
	search.focus();
	search.value = 'unmatched';
	search.dispatchEvent(new Event('input'));
	expect(host.querySelector('[role="status"]')?.textContent).toBe('No matches');
	expect(host.querySelector<HTMLElement>('.custom-select-group-label')?.hidden).toBe(true);
	key('Enter');
	expect(finish).not.toHaveBeenCalled();
	expect(document.activeElement).toBe(search);
});

it('keeps per-option actions reachable with arrow keys without replacing their option row', () => {
	const { renderer, host, finish } = popup(selectMarkup, 'selected');
	renderer.focus();
	key('ArrowRight');
	expect(document.activeElement).toBe(host.querySelector('.custom-select-action'));
	key(' ');
	expect(finish).toHaveBeenCalledExactlyOnceWith({ reason: 'action', actionId: 2 });
});

it('returns from options to search with arrows while Home and End keep their input-editing behavior', () => {
	const { renderer, host, finish } = popup(selectMarkup, 'search');
	renderer.focus();
	const search = host.querySelector<HTMLInputElement>('input')!;
	search.value = 'provider';
	search.dispatchEvent(new Event('input'));
	key('ArrowDown');
	expect(document.activeElement?.textContent).toBe('Alpha');
	key('ArrowUp');
	expect(document.activeElement).toBe(search);
	expect(search.value).toBe('provider');
	for (const value of ['Home', 'End']) {
		const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true });
		search.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(search);
	}
	key('ArrowUp');
	expect(document.activeElement?.textContent).toBe('Beta');
	key('ArrowDown');
	expect(document.activeElement).toBe(search);
	expect(finish).not.toHaveBeenCalled();
});

it('navigates vertically from row actions relative to their option and keeps Home/End on the option list', () => {
	const { renderer, host, finish } = popup(selectMarkup, 'selected');
	renderer.focus();
	key('ArrowRight');
	key('ArrowDown');
	expect(document.activeElement?.textContent).toBe('Beta');
	key('ArrowUp');
	key('ArrowRight');
	key('ArrowUp');
	expect(document.activeElement).toBe(host.querySelector('input'));
	key('ArrowDown');
	key('ArrowRight');
	key('End');
	expect(document.activeElement?.textContent).toBe('Beta');
	key('Home');
	expect(document.activeElement?.textContent).toBe('Alpha');
	key('ArrowRight');
	key('Tab', true);
	expect(finish).toHaveBeenCalledExactlyOnceWith({ reason: 'tab', actionId: null, backward: true });
});

it('does not navigate, submit or dismiss while an IME composition is active', () => {
	const { renderer, host, finish } = popup(selectMarkup, 'search');
	renderer.focus();
	const search = host.querySelector('input')!;
	for (const value of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Escape', 'Tab']) {
		const event = new KeyboardEvent('keydown', {
			key: value,
			isComposing: true,
			bubbles: true,
			cancelable: true,
		});
		search.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(search);
	}
	expect(finish).not.toHaveBeenCalled();
});

it.each([false, true])('reports Tab direction to the requesting window (backward: %s)', (backward) => {
	const { renderer, finish } = popup(selectMarkup, 'search');
	renderer.focus();
	key('Tab', backward);
	expect(finish).toHaveBeenCalledExactlyOnceWith({ reason: 'tab', actionId: null, backward });
});

it('finishes once and detaches all handlers on disposal', () => {
	const { renderer, host, finish } = popup('<div><button role="menuitem" data-popup-action="1">One</button></div>');
	const button = host.querySelector<HTMLButtonElement>('button')!;
	button.click();
	button.click();
	expect(finish).toHaveBeenCalledOnce();
	renderer.dispose();
	button.click();
	expect(finish).toHaveBeenCalledOnce();
	expect(host.childElementCount).toBe(0);
});

it('does not dispatch malformed action identifiers', () => {
	const { host, finish } = popup('<div><button role="menuitem" data-popup-action="99999">Invalid</button></div>');
	host.querySelector<HTMLButtonElement>('button')!.click();
	expect(finish).not.toHaveBeenCalled();
});
