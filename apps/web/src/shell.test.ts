/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.resetModules();
	document.body.replaceChildren();
	vi.useRealTimers();
});

it('cancels a detached toast timer and advances its queue only once', async () => {
	vi.useFakeTimers();
	const { toast } = await import('./shell');
	toast('First');
	vi.advanceTimersByTime(1000);
	toast('Second');
	document.querySelector('.toast')!.remove();
	await Promise.resolve();
	expect(document.querySelector('.toast')?.textContent).toBe('Second');
	vi.advanceTimersByTime(2200);
	expect(document.querySelector('.toast')?.textContent).toBe('Second');
	vi.advanceTimersByTime(1000);
	expect(document.querySelector('.toast')).toBeNull();
});

it('puts feedback in the active modal and releases it when the dialog goes away', async () => {
	vi.useFakeTimers();
	const { toast } = await import('./shell');
	document.body.innerHTML = '<dialog open></dialog><dialog open></dialog>';
	const modal = document.querySelectorAll('dialog')[1];
	toast('Copied');
	expect(modal.querySelector('[role="status"]')?.textContent).toBe('Copied');
	modal.remove();
	await Promise.resolve();
	toast('Again');
	expect(document.querySelector('dialog > .toast')?.textContent).toBe('Again');
	vi.runAllTimers();
	expect(document.querySelector('.toast')).toBeNull();
});

it('removes account-menu document listeners when the shell is replaced', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
	document.body.innerHTML = '<div id="app"></div>';
	const { shell } = await import('./shell');
	const added = vi.spyOn(document, 'addEventListener');
	const removed = vi.spyOn(document, 'removeEventListener');
	shell('files', 'Files');
	document.querySelector<HTMLButtonElement>('#brand-menu-toggle')!.click();
	const outsideClick = added.mock.calls.find(([type]) => type === 'click')?.[1];
	expect(outsideClick).toBeTypeOf('function');
	shell('links', 'Links');
	await Promise.resolve();
	expect(removed).toHaveBeenCalledWith('click', outsideClick);
});

it('keeps one account menu when switching layouts and exposes shortcut help without command search', async () => {
	let resize!: () => void;
	const viewport = {
		matches: false,
		addEventListener: (_: string, fn: () => void) => {
			resize = fn;
		},
		removeEventListener: vi.fn(),
	};
	vi.stubGlobal('matchMedia', () => viewport);
	document.body.innerHTML = '<div id="app"></div>';
	const { shell } = await import('./shell');
	shell('files', 'Files');
	const menu = document.querySelector('.sidebar > .brand-menu-wrap');
	expect(menu).toBeTruthy();
	const open = vi.fn();
	expect(document.querySelector('.sidebar-search')).toBeNull();
	document.addEventListener('truespace:open-shortcuts', open, { once: true });
	document.querySelector<HTMLButtonElement>('.sidebar-head [data-shortcuts-open]')!.click();
	expect(open).toHaveBeenCalledOnce();
	viewport.matches = true;
	resize();
	expect(document.querySelector('.sidebar-head > .brand-menu-wrap')).toBe(menu);
	expect(document.querySelector<HTMLButtonElement>('#brand-menu-toggle')?.disabled).toBe(true);
	viewport.matches = false;
	resize();
	expect(document.querySelector('.sidebar > .brand-menu-wrap')).toBe(menu);
	expect(document.querySelectorAll('#account-popover')).toHaveLength(1);
	expect(document.querySelector<HTMLButtonElement>('#brand-menu-toggle')?.disabled).toBe(false);
});

it('formats a delayed unauthorized response without logging out a newer session', async () => {
	const stored = new Map([['r2_session_token', 'new-session-token']]);
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => stored.set(key, value),
		removeItem: (key: string) => stored.delete(key),
	});
	const pushState = vi.spyOn(history, 'pushState');
	const { ApiError } = await import('./api/client');
	const { errorMessage } = await import('./shell');
	expect(errorMessage(new ApiError('Expired old session', 401, 'UNAUTHORIZED'))).toBe(
		'Your session expired. Sign in again.',
	);
	expect(stored.get('r2_session_token')).toBe('new-session-token');
	expect(pushState).not.toHaveBeenCalled();
});

it('renders all statically declared UI icons through the shared registry', async () => {
	const modules = import.meta.glob('./**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<
		string,
		string
	>;
	const names = new Set<string>();
	for (const [path, source] of Object.entries(modules)) {
		if (path.endsWith('.test.ts')) continue;
		for (const match of source.matchAll(/(?:data-lucide="|\bicon:\s*'|\biconMarkup\(')([a-z][a-z0-9-]*)/g))
			names.add(match[1]);
	}
	document.body.innerHTML = `<div id="app">${[...names].map((name) => `<i data-lucide="${name}"></i>`).join('')}</div>`;
	const { refreshIcons } = await import('./shell');
	refreshIcons();
	expect([...document.querySelectorAll('i[data-lucide]')].map((node) => node.getAttribute('data-lucide'))).toEqual([]);
	expect(document.querySelectorAll('svg').length).toBe(names.size);
	const previous = document.querySelector('svg');
	const fragment = document.createElement('span');
	fragment.innerHTML = '<i class="tree-caret-icon" data-lucide="chevron-down"></i>';
	refreshIcons(fragment);
	expect(fragment.querySelector('svg.tree-caret-icon')?.getAttribute('aria-hidden')).toBe('true');
	refreshIcons();
	expect(document.querySelector('svg')).toBe(previous);
});

it('opens and traverses the account menu with standard menu keys', async () => {
	let onViewportChange: (() => void) | undefined;
	const viewport = {
		matches: false,
		addEventListener: (_type: string, listener: () => void) => (onViewportChange = listener),
		removeEventListener: vi.fn(),
	};
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	vi.stubGlobal('matchMedia', () => viewport);
	document.body.innerHTML = '<div id="app"></div>';
	const { shell } = await import('./shell');
	shell('files', 'Files');
	expect(document.title).toBe('Files · TrueSpace');
	expect(document.querySelector<HTMLAnchorElement>('.skip-link')?.getAttribute('href')).toBe('#main-content');
	expect(document.querySelector<HTMLElement>('#main-content')?.tabIndex).toBe(-1);
	expect(document.querySelector('#page-heading')?.textContent).toBe('Files');
	expect(document.querySelector('.shell-brand-logo')?.getAttribute('aria-hidden')).toBe('true');
	expect(document.querySelector('.shell-brand-logo + .brand-full')?.textContent).toBe('TrueSpace');

	const toggle = document.querySelector<HTMLButtonElement>('#brand-menu-toggle')!;
	const popover = document.querySelector<HTMLElement>('#account-popover')!;
	toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));

	expect(popover.hidden).toBe(false);
	expect(toggle.getAttribute('aria-expanded')).toBe('true');
	expect(document.activeElement).toBe(popover.querySelector('[role="menuitem"]'));

	document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'End' }));
	expect(document.activeElement).toBe(popover.querySelector('#account-logout'));

	document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
	expect(popover.hidden).toBe(true);
	expect(document.activeElement).toBe(toggle);

	viewport.matches = true;
	onViewportChange?.();
	expect(toggle.disabled).toBe(true);
	expect(toggle.tabIndex).toBe(-1);
	expect(toggle.hasAttribute('aria-hidden')).toBe(true);
});

it('closes an open account menu and moves focus when the viewport mode changes', async () => {
	let onViewportChange: (() => void) | undefined;
	const viewport = {
		matches: false,
		addEventListener: (_type: string, listener: () => void) => (onViewportChange = listener),
		removeEventListener: vi.fn(),
	};
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	vi.stubGlobal('matchMedia', () => viewport);
	document.body.innerHTML = '<div id="app"></div>';
	const { shell } = await import('./shell');
	shell('files', 'Files');

	const desktopToggle = document.querySelector<HTMLButtonElement>('#brand-menu-toggle')!;
	const mobileToggle = document.querySelector<HTMLButtonElement>('#mobile-account-toggle')!;
	const popover = document.querySelector<HTMLElement>('#account-popover')!;
	desktopToggle.click();
	expect(popover.hidden).toBe(false);

	viewport.matches = true;
	onViewportChange?.();
	expect(popover.hidden).toBe(true);
	expect(desktopToggle.disabled).toBe(true);
	expect(document.activeElement).toBe(mobileToggle);

	mobileToggle.click();
	expect(popover.hidden).toBe(false);
	viewport.matches = false;
	onViewportChange?.();
	expect(popover.hidden).toBe(true);
	expect(desktopToggle.disabled).toBe(false);
	expect(document.activeElement).toBe(desktopToggle);
});
