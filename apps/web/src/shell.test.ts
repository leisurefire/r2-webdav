/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it('opens and traverses the account menu with standard menu keys', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	document.body.innerHTML = '<div id="app"></div>';
	const { shell } = await import('./shell');
	shell('files', 'Files');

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
});
