/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';

const mocks = vi.hoisted(() => ({
	invoke: vi.fn(),
	close: vi.fn(),
	listen: vi.fn(),
	unlisten: vi.fn(),
	devices: vi.fn(),
	aiModels: vi.fn(),
	saveModels: vi.fn(),
	saveModel: vi.fn(),
	render: vi.fn(),
	toast: vi.fn(),
}));

vi.mock('../platform/desktop', () => ({ isDesktop: true, desktopInvoke: mocks.invoke }));
vi.mock('../platform/desktopMenus', () => ({
	showDesktopMenu: vi.fn().mockResolvedValue(false),
	cancelDesktopMenu: vi.fn(),
}));
vi.mock('@tauri-apps/api/window', () => ({
	getCurrentWindow: () => ({ close: mocks.close, listen: mocks.listen }),
}));
vi.mock('../api/client', () => ({
	API_BASE: 'https://dav.example.com',
	api: { devices: mocks.devices, aiModels: mocks.aiModels },
	availableAiModels: () => ['example/default'],
	aiModelForAction: () => 'example/default',
	saveAiModelForAction: mocks.saveModel,
	saveAvailableAiModels: mocks.saveModels,
}));
vi.mock('../shell', async () => {
	const { html } = await import('../ui/markup');
	return {
		html,
		confirmAction: vi.fn(),
		errorMessage: (error: unknown) => String(error),
		loadingMarkup: () => '<span>Loading</span>',
		navigate: vi.fn(),
		refreshIcons: vi.fn(),
		render: mocks.render,
		toast: mocks.toast,
	};
});

import { disposeSettings, openSettingsModal, renderSettingsWindow } from './settings';

beforeEach(() => {
	vi.clearAllMocks();
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
	});
	setLocale('en');
	document.body.innerHTML = '<div id="app"></div>';
	mocks.listen.mockResolvedValue(mocks.unlisten);
	mocks.close.mockResolvedValue(undefined);
	mocks.devices.mockResolvedValue([]);
	mocks.aiModels.mockResolvedValue(['example/new']);
});

afterEach(() => {
	disposeSettings();
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

it('opens native settings from the desktop workspace without mounting a modal', async () => {
	await openSettingsModal('calendar');
	expect(mocks.invoke).toHaveBeenCalledWith('desktop_open_settings', { tab: 'calendar' });
	expect(document.querySelector('dialog')).toBeNull();
	expect(document.querySelector('#settings-window')).toBeNull();
});

it('mounts shared settings in the window and initializes models and devices only when needed', async () => {
	let resolveDevices!: (devices: []) => void;
	mocks.devices.mockReturnValue(new Promise<[]>((resolve) => (resolveDevices = resolve)));
	await renderSettingsWindow('connection');
	expect(document.querySelector('#app > main#settings-window')).not.toBeNull();
	expect(document.querySelector('dialog')).toBeNull();
	expect(document.querySelector('[data-settings-close]')).toBeNull();
	expect(mocks.devices).not.toHaveBeenCalled();
	expect(mocks.aiModels).not.toHaveBeenCalled();
	expect(document.querySelectorAll('.custom-select')).toHaveLength(2);
	document.querySelector<HTMLButtonElement>('[data-settings-tab="ai"]')!.click();
	expect(document.querySelectorAll('.custom-select')).toHaveLength(8);
	expect(document.querySelectorAll('.custom-select-search-input')).toHaveLength(6);
	expect(mocks.aiModels).not.toHaveBeenCalled();
	const devicesTab = document.querySelector<HTMLButtonElement>('[data-settings-tab="devices"]')!;
	devicesTab.click();
	devicesTab.click();
	expect(mocks.devices).toHaveBeenCalledTimes(1);
	resolveDevices([]);
	await vi.waitFor(() =>
		expect(document.querySelector('[data-settings-devices]')?.textContent).toContain('No signed-in devices'),
	);
	devicesTab.click();
	expect(mocks.devices).toHaveBeenCalledTimes(1);
	disposeSettings();
	expect(document.querySelectorAll('.custom-select-menu')).toHaveLength(0);
	expect(mocks.unlisten).toHaveBeenCalledTimes(1);
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
	expect(mocks.close).not.toHaveBeenCalled();
});

it('changes the existing window tab in response to the native single-instance event', async () => {
	await renderSettingsWindow('connection');
	const root = document.querySelector('#settings-window');
	const [event, callback] = mocks.listen.mock.calls[0];
	expect(event).toBe('truespace:settings-tab');
	callback({ payload: { tab: 'calendar' } });
	expect(document.querySelector('#settings-window')).toBe(root);
	expect(document.querySelector<HTMLElement>('[data-settings-panel="calendar"]')?.hidden).toBe(false);
	expect(document.querySelector('[data-settings-tab="calendar"]')?.getAttribute('aria-selected')).toBe('true');
	callback({ payload: { tab: 'unknown' } });
	expect(document.querySelector<HTMLElement>('[data-settings-panel="connection"]')?.hidden).toBe(false);
});

it('persists custom model typing before a native close can skip change and blur', async () => {
	await renderSettingsWindow('ai');
	const select = document.querySelector<HTMLSelectElement>('[data-ai-model-select="chat"]')!;
	select.value = '__custom__';
	select.dispatchEvent(new Event('change'));
	const input = document.querySelector<HTMLInputElement>('[data-ai-model-custom="chat"]')!;
	expect(document.activeElement).toBe(input);
	input.value = 'provider/custom-model';
	input.dispatchEvent(new Event('input'));
	expect(mocks.saveModel).toHaveBeenLastCalledWith('chat', 'provider/custom-model');
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
	await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
});

it('shows invalid custom model syntax and stores the corrected model', async () => {
	await renderSettingsWindow('ai');
	const select = document.querySelector<HTMLSelectElement>('[data-ai-model-select="chat"]')!;
	select.value = '__custom__';
	select.dispatchEvent(new Event('change'));
	const input = document.querySelector<HTMLInputElement>('[data-ai-model-custom="chat"]')!;
	const hint = document.getElementById(input.getAttribute('aria-describedby')!)!;
	for (const bad of ['', 'two words', 'a'.repeat(201)]) {
		input.value = bad;
		input.dispatchEvent(new Event('input'));
		expect(hint.hidden).toBe(false);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(mocks.saveModel).not.toHaveBeenCalled();
	}
	input.value = 'provider/name:latest';
	input.dispatchEvent(new Event('input'));
	expect(hint.hidden).toBe(true);
	expect(input.getAttribute('aria-invalid')).toBe('false');
	expect(mocks.saveModel).toHaveBeenCalledWith('chat', input.value);
});

it('lets the user retry the device list without reopening settings', async () => {
	mocks.devices.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce([]);
	await renderSettingsWindow('devices');
	await vi.waitFor(() => expect(document.querySelector('[data-retry-devices]')).toBeTruthy());
	document.querySelector<HTMLButtonElement>('[data-retry-devices]')!.click();
	await vi.waitFor(() =>
		expect(document.querySelector('[data-settings-devices]')?.textContent).toContain('No signed-in devices'),
	);
	expect(mocks.devices).toHaveBeenCalledTimes(2);
	expect(document.querySelector('[data-retry-devices]')).toBeNull();
});

it('uses a selection fallback if the clipboard is blocked', async () => {
	await renderSettingsWindow('connection');
	const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
	vi.stubGlobal('navigator', { clipboard: { writeText } });
	const input = document.querySelector<HTMLInputElement>('#settings-caldav-url')!;
	document.querySelector<HTMLButtonElement>('#settings-caldav-url + [data-copy]')!.click();
	await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('selected')));
	expect(writeText).toHaveBeenCalledWith('https://dav.example.com/caldav/');
	expect(document.activeElement).toBe(input);
	expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
});

it('reuses the window when changing language and releases the previous dropdowns and listeners', async () => {
	await renderSettingsWindow('language');
	const chromeChanged = vi.fn();
	document.addEventListener('truespace:locale-changed', chromeChanged, { once: true });
	const root = document.querySelector('#settings-window');
	const language = document.querySelector<HTMLSelectElement>('#language-select')!;
	language.value = 'zh';
	language.dispatchEvent(new Event('change'));
	await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalledTimes(2));
	expect(document.querySelector('#settings-window')).not.toBe(root);
	expect(document.querySelector('#settings-modal-title-language')?.textContent).toBe('语言');
	expect(localStorage.getItem('r2_locale')).toBe('zh');
	expect(chromeChanged).toHaveBeenCalledTimes(1);
	expect(document.querySelectorAll('.custom-select-menu')).toHaveLength(2);
	expect(mocks.unlisten).toHaveBeenCalledTimes(1);
	expect(mocks.close).not.toHaveBeenCalled();
	expect(mocks.render).not.toHaveBeenCalled();
});

it('updates calendar preferences from the other window without replacing the active settings view', async () => {
	await renderSettingsWindow('calendar');
	const root = document.querySelector('#settings-window');
	localStorage.setItem('r2_calendar_week_start', 'sunday');
	localStorage.setItem('r2_calendar_lunar', '0');
	window.dispatchEvent(new StorageEvent('storage', { key: 'r2_calendar_lunar' }));
	expect(document.querySelector('#settings-window')).toBe(root);
	expect(document.querySelector<HTMLInputElement>('#calendar-lunar-setting')?.checked).toBe(false);
	expect(document.querySelector<HTMLSelectElement>('#calendar-week-start')?.value).toBe('sunday');
});

it('dismisses a dropdown before Escape closes the native window', async () => {
	await renderSettingsWindow('language');
	document.querySelector<HTMLButtonElement>('#language-select + .custom-select-trigger')!.click();
	await vi.waitFor(() =>
		expect(document.querySelector('#language-select + .custom-select-trigger')?.getAttribute('aria-expanded')).toBe(
			'true',
		),
	);
	const menu = document.querySelector<HTMLElement>('.custom-select-menu')!;
	menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	await Promise.resolve();
	expect(mocks.close).not.toHaveBeenCalled();
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
	await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
});

it('ignores model responses after the settings window is disposed', async () => {
	let resolveModels!: (models: string[]) => void;
	mocks.aiModels.mockReturnValue(new Promise<string[]>((resolve) => (resolveModels = resolve)));
	await renderSettingsWindow('ai');
	document.querySelector<HTMLButtonElement>('#ai-pull-models')!.click();
	disposeSettings();
	resolveModels(['example/new']);
	await Promise.resolve();
	expect(mocks.saveModels).not.toHaveBeenCalled();
	expect(mocks.toast).not.toHaveBeenCalled();
	expect(document.querySelectorAll('.custom-select-menu')).toHaveLength(0);
});
