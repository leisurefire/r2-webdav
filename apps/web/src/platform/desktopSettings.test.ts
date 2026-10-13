/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { locale, setLocale } from '../i18n';
import { initializeSettingsSync, parseSettingsTab } from './desktopSettings';

let cleanup: (() => void) | undefined;

beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
	});
	setLocale('en');
});

afterEach(() => {
	cleanup?.();
	cleanup = undefined;
	vi.unstubAllGlobals();
});

function dispatchStorage(key: string, storageArea: object = localStorage): void {
	const event = new StorageEvent('storage', { key });
	Object.defineProperty(event, 'storageArea', { value: storageArea });
	window.dispatchEvent(event);
}

it('only accepts known setting destinations', () => {
	expect(parseSettingsTab('devices')).toBe('devices');
	expect(parseSettingsTab('about')).toBe('about');
	expect(parseSettingsTab('ai')).toBe('ai');
	for (const value of ['../login', '<script>', null, undefined, {}, 'CONNECTION']) {
		expect(parseSettingsTab(value)).toBe('connection');
	}
});

it('updates the locale from shared storage once and removes its listener on cleanup', async () => {
	const changed = vi.fn();
	const chromeChanged = vi.fn();
	document.addEventListener('truespace:locale-changed', chromeChanged, { once: true });
	cleanup = initializeSettingsSync({ onLocaleChange: changed });
	localStorage.setItem('r2_locale', 'zh');
	dispatchStorage('r2_locale');
	dispatchStorage('r2_locale');
	await Promise.resolve();
	expect(locale).toBe('zh');
	expect(document.documentElement.lang).toBe('zh-CN');
	expect(changed).toHaveBeenCalledTimes(1);
	expect(chromeChanged).toHaveBeenCalledTimes(1);
	cleanup();
	localStorage.setItem('r2_locale', 'en');
	dispatchStorage('r2_locale');
	await Promise.resolve();
	expect(locale).toBe('zh');
	expect(changed).toHaveBeenCalledTimes(1);
});

it('notifies calendar and AI consumers without rerendering for unrelated or session storage writes', () => {
	const calendarChanged = vi.fn();
	const aiChanged = vi.fn();
	const localeChanged = vi.fn();
	const preferencesChanged = vi.fn();
	document.addEventListener('truespace:calendar-settings-changed', calendarChanged);
	document.addEventListener('truespace:ai-settings-changed', aiChanged);
	cleanup = initializeSettingsSync({ onLocaleChange: localeChanged, onPreferenceChange: preferencesChanged });
	try {
		dispatchStorage('r2_calendar_lunar');
		dispatchStorage('r2_ai_model_chat');
		dispatchStorage('r2_calendar_cache');
		dispatchStorage('r2_calendar_lunar', {});
		expect(calendarChanged).toHaveBeenCalledTimes(1);
		expect(aiChanged).toHaveBeenCalledTimes(1);
		expect(preferencesChanged.mock.calls).toEqual([['r2_calendar_lunar'], ['r2_ai_model_chat']]);
		expect(localeChanged).not.toHaveBeenCalled();
	} finally {
		document.removeEventListener('truespace:calendar-settings-changed', calendarChanged);
		document.removeEventListener('truespace:ai-settings-changed', aiChanged);
	}
});
