import { locale, setLocale, type Locale } from '../i18n';
import { tryGetLocalStorage } from '../utils/storage';
import { desktopInvoke, isDesktop } from './desktop';

export type SettingsTab = 'connection' | 'language' | 'calendar' | 'ai' | 'devices' | 'about';

export function parseSettingsTab(value: unknown): SettingsTab {
	return value === 'language' || value === 'calendar' || value === 'ai' || value === 'devices' || value === 'about'
		? value
		: 'connection';
}

export const isSettingsWindow = isDesktop && new URLSearchParams(location.search).get('desktopWindow') === 'settings';

export async function openDesktopSettings(tab: SettingsTab = 'connection'): Promise<void> {
	await desktopInvoke('desktop_open_settings', { tab: parseSettingsTab(tab) });
}

export async function closeSettingsWindow(): Promise<void> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	await getCurrentWindow().close();
}

export async function listenForSettingsTab(activate: (tab: SettingsTab) => void): Promise<() => void> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	return getCurrentWindow().listen<{ tab?: unknown }>('truespace:settings-tab', (event) => {
		activate(parseSettingsTab(event.payload?.tab));
	});
}

const calendarKeys = new Set(['r2_calendar_week_start', 'r2_calendar_lunar', 'r2_calendar_china_holidays']);

/** The native webviews share one origin/profile; storage events update the other windows only. */
export function initializeSettingsSync(options: {
	onLocaleChange: () => void | Promise<void>;
	onPreferenceChange?: (key: string | null) => void;
}): () => void {
	const synchronize = (event: StorageEvent) => {
		try {
			if (event.storageArea && event.storageArea !== localStorage) return;
		} catch {
			return;
		}
		const key = event.key;
		if (key === 'r2_locale' || key === null) {
			const stored = tryGetLocalStorage('r2_locale');
			const next: Locale =
				stored === 'en' || stored === 'zh' ? stored : navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
			if (next !== locale) {
				setLocale(next);
				document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
				document.dispatchEvent(new CustomEvent('truespace:locale-changed'));
				void Promise.resolve().then(options.onLocaleChange).catch(console.error);
			}
		}
		const calendarChanged = key === null || calendarKeys.has(key);
		const aiChanged = key === null || key === 'r2_ai_models' || key.startsWith('r2_ai_model_');
		if (calendarChanged) {
			document.dispatchEvent(new CustomEvent('truespace:calendar-settings-changed'));
		}
		if (aiChanged) {
			document.dispatchEvent(new CustomEvent('truespace:ai-settings-changed'));
		}
		if (calendarChanged || aiChanged) options.onPreferenceChange?.(key);
	};
	window.addEventListener('storage', synchronize);
	return () => window.removeEventListener('storage', synchronize);
}
