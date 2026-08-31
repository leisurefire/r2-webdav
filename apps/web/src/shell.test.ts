/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
	document.body.replaceChildren();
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
	expect(document.querySelector<HTMLImageElement>('.shell-brand-logo')?.getAttribute('src')).toBe('/favicon.png');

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
