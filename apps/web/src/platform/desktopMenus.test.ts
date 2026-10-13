// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ enabled: true, invoke: vi.fn() }));
vi.mock('./desktop', () => ({
	get isDesktop() {
		return native.enabled;
	},
	desktopInvoke: native.invoke,
}));

import { showDesktopMenu } from './desktopMenus';
import type { DesktopMenuResult } from './desktopPopupTypes';

const selection = (actionId: number): DesktopMenuResult => ({ reason: 'action', actionId });
const dismissed: DesktopMenuResult = { reason: 'dismiss', actionId: null };
function popup() {
	const args = native.invoke.mock.calls.find(([command]) => command === 'desktop_popup_menu')![1];
	const template = document.createElement('template');
	template.innerHTML = args.markup;
	return { args, root: template.content.firstElementChild as HTMLElement };
}

function menu(markup = '<button role="menuitem">Rename</button>') {
	const host = document.createElement('div');
	host.innerHTML = `<button data-toggle aria-expanded="false">More</button><div data-menu hidden>${markup}</div>`;
	document.body.append(host);
	return {
		host,
		toggle: host.querySelector<HTMLButtonElement>('[data-toggle]')!,
		container: host.querySelector<HTMLElement>('[data-menu]')!,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => (resolve = next));
	return { promise, resolve };
}

describe('native action menus', () => {
	beforeEach(() => {
		native.enabled = true;
		native.invoke.mockReset().mockResolvedValue(dismissed);
	});
	afterEach(() => {
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	it('maps visible, disabled, checked and separator items from the shared menu', async () => {
		const { container, toggle } = menu(`
			<div role="separator"></div>
			<button role="menuitem" hidden>Hidden</button>
			<div style="display:none"><button role="menuitem">Also hidden</button></div>
			<button role="menuitem">Rename & move</button>
			<div class="account-menu-separator"></div><div role="separator"></div>
			<button role="menuitem" disabled>Unavailable</button>
			<button role="menuitemcheckbox" aria-checked="true">Full width</button>
			<button role="menuitemradio" aria-checked="false" aria-label="Serif">Aa Serif</button>
			<div role="separator"></div>`);
		expect(await showDesktopMenu(container, toggle)).toBe(true);
		const { args, root } = popup();
		expect(args.actionIds).toEqual([1, 2, 3, 4]);
		expect(root.textContent).not.toContain('Hidden');
		expect(root.textContent).not.toContain('Also hidden');
		expect(root.querySelector('[data-popup-action="2"]')?.hasAttribute('disabled')).toBe(true);
		expect(root.querySelector('[role="menuitemcheckbox"]')?.getAttribute('aria-checked')).toBe('true');
		expect(root.querySelector('[role="menuitemradio"]')?.getAttribute('aria-label')).toBe('Serif');
		expect(root.querySelector('.account-menu-separator')).not.toBeNull();
		expect(args.anchor).toEqual({ x: 0, y: 0, width: 0, height: 0 });
		expect(container.hidden).toBe(true);
		expect(toggle.getAttribute('aria-expanded')).toBe('false');
	});

	it('dispatches the original action and preserves the focus chosen by that action', async () => {
		const { container, toggle } = menu();
		const destination = document.createElement('input');
		document.body.append(destination);
		const action = vi.fn(() => destination.focus());
		container.querySelector('button')!.addEventListener('click', action);
		native.invoke.mockResolvedValue(selection(1));
		await showDesktopMenu(container, toggle);
		expect(action).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(destination);
	});

	it('returns focus on cancellation without activating an action', async () => {
		const { container, toggle } = menu();
		const action = vi.fn();
		container.querySelector('button')!.addEventListener('click', action);
		await showDesktopMenu(container, toggle);
		expect(action).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(toggle);
	});

	it('does not steal focus from another workflow while the menu is open', async () => {
		const pending = deferred<DesktopMenuResult | null>();
		native.invoke.mockReturnValue(pending.promise);
		const { container, toggle } = menu();
		const destination = document.createElement('input');
		document.body.append(destination);
		const opened = showDesktopMenu(container, toggle);
		await Promise.resolve();
		destination.focus();
		pending.resolve(null);
		await opened;
		expect(document.activeElement).toBe(destination);
	});

	it.each(['disabled', 'removed', 'hidden'])(
		'rejects an action that became %s during the native popup',
		async (change) => {
			const pending = deferred<DesktopMenuResult | null>();
			native.invoke.mockReturnValue(pending.promise);
			const { container, toggle } = menu();
			const button = container.querySelector('button')!;
			const action = vi.fn();
			button.addEventListener('click', action);
			const opened = showDesktopMenu(container, toggle);
			await Promise.resolve();
			if (change === 'disabled') button.disabled = true;
			else if (change === 'hidden') button.hidden = true;
			else button.remove();
			pending.resolve(selection(1));
			await opened;
			expect(action).not.toHaveBeenCalled();
		},
	);

	it('opens a replacement immediately, cancels the old token and ignores its stale selection', async () => {
		const first = menu();
		const second = menu();
		const firstResult = deferred<DesktopMenuResult | null>();
		const secondResult = deferred<DesktopMenuResult | null>();
		let popups = 0;
		native.invoke.mockImplementation((command: string) =>
			command === 'desktop_popup_menu'
				? ++popups === 1
					? firstResult.promise
					: secondResult.promise
				: Promise.resolve(),
		);
		const firstAction = vi.fn();
		const secondAction = vi.fn();
		first.container.querySelector('button')!.addEventListener('click', firstAction);
		second.container.querySelector('button')!.addEventListener('click', secondAction);
		const firstOpened = showDesktopMenu(first.container, first.toggle);
		await Promise.resolve();
		const secondOpened = showDesktopMenu(second.container, second.toggle);
		await Promise.resolve();
		expect(popups).toBe(2);
		expect(native.invoke).toHaveBeenCalledWith('desktop_popup_cancel', { clientToken: popup().args.clientToken });
		expect(first.toggle.getAttribute('aria-expanded')).toBe('false');
		firstResult.resolve(selection(1));
		await firstOpened;
		await Promise.resolve();
		secondResult.resolve(selection(1));
		await secondOpened;
		expect(firstAction).not.toHaveBeenCalled();
		expect(secondAction).toHaveBeenCalledOnce();
	});

	it('does not activate detached content after navigation', async () => {
		const pending = deferred<DesktopMenuResult | null>();
		native.invoke.mockReturnValue(pending.promise);
		const { container, toggle, host } = menu();
		const action = vi.fn();
		container.querySelector('button')!.addEventListener('click', action);
		const opened = showDesktopMenu(container, toggle);
		await Promise.resolve();
		host.remove();
		pending.resolve(selection(1));
		expect(await opened).toBe(true);
		expect(action).not.toHaveBeenCalled();
	});

	it('allows the web menu fallback when native creation fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		native.invoke.mockRejectedValue(new Error('Native menu unavailable'));
		const { container, toggle } = menu();
		expect(await showDesktopMenu(container, toggle)).toBe(false);
		expect(toggle.getAttribute('aria-expanded')).toBe('false');
	});

	it('does not invoke native commands in a browser', async () => {
		native.enabled = false;
		const { container, toggle } = menu();
		expect(await showDesktopMenu(container, toggle)).toBe(false);
		expect(native.invoke).not.toHaveBeenCalled();
	});

	it('preserves long searchable lists beyond the old Win32 menu limit', async () => {
		const { container, toggle } = menu(
			Array.from({ length: 129 }, (_, index) => `<button role="option">Model ${index}</button>`).join(''),
		);
		expect(await showDesktopMenu(container, toggle)).toBe(true);
		expect(popup().args.actionIds).toHaveLength(129);
	});

	it('reads action items inside the actual CSS-hidden popover while excluding hidden controls', async () => {
		const { readFileSync } = await import('node:fs');
		const styles = readFileSync('src/styles.css', 'utf8');
		const noteStyles = readFileSync('src/styles/notes.css', 'utf8');
		const sheet = document.createElement('style');
		sheet.textContent = `${styles}\n${noteStyles}`;
		document.body.append(sheet);
		const { container, toggle, host } = menu(`
			<div class="note-font-card"><button class="note-font-choice" role="menuitemradio" aria-checked="true" aria-label="Sans serif"><span>Aa</span><span>Sans serif</span></button></div>
			<button role="menuitemcheckbox" aria-checked="false">Full width</button>
			<button role="menuitemcheckbox" aria-checked="true">Show line numbers</button>
			<button class="mobile-note-export" role="menuitem" hidden>Export mobile</button>`);
		host.classList.add('action-menu');
		container.hidden = false;
		container.classList.add('action-menu-popover');
		expect(getComputedStyle(container).display).toBe('none');
		await showDesktopMenu(container, toggle);
		const { root } = popup();
		expect(root.querySelectorAll('[data-popup-action]')).toHaveLength(3);
		expect(root.querySelector('.note-font-card')).not.toBeNull();
		expect(root.querySelector('.note-font-choice')?.getAttribute('aria-checked')).toBe('true');
		expect(root.textContent).not.toContain('Export mobile');
	});

	it('only captures desktop-only actions that are visible in the owner', async () => {
		const { container, toggle } = menu(`
			<button class="desktop-only-action" role="menuitemcheckbox" aria-checked="false">Full width</button>
			<button class="desktop-only-action" role="menuitem" hidden>Hidden action</button>
			<div style="display:none"><button class="desktop-only-action" role="menuitem">Hidden ancestor</button></div>
			<button class="desktop-only-action" role="menuitem" aria-hidden="true">ARIA hidden</button>`);
		await showDesktopMenu(container, toggle);
		const { root, args } = popup();
		expect(args.actionIds).toEqual([1]);
		expect(root.querySelector('[data-popup-action]')?.textContent).toBe('Full width');
		expect(root.textContent).not.toContain('Hidden action');
		expect(root.textContent).not.toContain('Hidden ancestor');
		expect(root.querySelector('[aria-hidden="true"]')?.hasAttribute('data-popup-action')).toBe(false);
	});

	it.each([false, true])('returns Tab to the adjacent owner control (backward: %s)', async (backward) => {
		const before = document.createElement('button');
		document.body.append(before);
		const { container, toggle } = menu();
		const after = document.createElement('button');
		document.body.append(after);
		toggle.focus();
		native.invoke.mockResolvedValue({ reason: 'tab', actionId: null, backward });
		await showDesktopMenu(container, toggle);
		expect(document.activeElement).toBe(backward ? before : after);
	});

	it('does not restore owner focus after a popup loses focus to another window', async () => {
		const { container, toggle } = menu();
		native.invoke.mockResolvedValue(null);
		await showDesktopMenu(container, toggle);
		expect(document.activeElement).toBe(document.body);
	});

	it('cancels disconnected menus and releases owner actions', async () => {
		const pending = deferred<DesktopMenuResult | null>();
		native.invoke.mockImplementation((command: string) =>
			command === 'desktop_popup_menu' ? pending.promise : Promise.resolve(),
		);
		const { container, toggle, host } = menu();
		const opened = showDesktopMenu(container, toggle);
		const token = popup().args.clientToken;
		host.remove();
		await Promise.resolve();
		expect(native.invoke).toHaveBeenCalledWith('desktop_popup_cancel', { clientToken: token });
		pending.resolve(selection(1));
		await opened;
	});
});
