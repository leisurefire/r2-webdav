/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	document.body.replaceChildren();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	vi.unstubAllGlobals();
});

it('opens without browser storage and activates settings tabs from the keyboard', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		removeItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
	});
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value() {
			this.setAttribute('open', '');
		},
	});
	const { openSettingsModal } = await import('./settings');
	await openSettingsModal('connection');
	const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
	const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
	tabs[0].focus();
	tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));

	expect(document.activeElement).toBe(tabs[1]);
	expect(tabs[0].getAttribute('aria-selected')).toBe('false');
	expect(tabs[0].tabIndex).toBe(-1);
	expect(tabs[1].getAttribute('aria-selected')).toBe('true');
	expect(tabs[1].tabIndex).toBe(0);
	expect(dialog.querySelector<HTMLElement>('[data-settings-panel="connection"]')?.hidden).toBe(true);
	expect(dialog.querySelector<HTMLElement>('[data-settings-panel="language"]')?.hidden).toBe(false);
	const privacyNotice = dialog.querySelector<HTMLElement>('[data-ai-privacy-notice]')?.textContent ?? '';
	expect(privacyNotice).toContain('newapi.127631.xyz');
	expect(privacyNotice).toMatch(/selection|context/i);
	expect(privacyNotice).toContain('API_KEY');
});
