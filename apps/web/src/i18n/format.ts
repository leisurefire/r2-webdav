import { locale, type Locale } from '../i18n';

// Only use regional preferences that match the selected UI language.
// Preserve Unicode extensions (including hour cycle) on matching locales.
export function resolveRegion(language: Locale, preferences: readonly string[]): string {
	for (const tag of preferences) {
		try {
			const region = new Intl.Locale(tag);
			if (region.language === language && (region.region || region.hourCycle || region.numberingSystem))
				return region.toString();
		} catch {
			// Ignore a malformed preference reported by a host WebView.
		}
	}
	return language === 'zh' ? 'zh-CN' : 'en-US';
}

export function formatLocale(language = locale): string {
	return resolveRegion(language, [navigator.language, ...(navigator.languages ?? [])]);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions, language = locale): string {
	return value.toLocaleString(formatLocale(language), options);
}

export function dateFormatter(options: Intl.DateTimeFormatOptions, language = locale): Intl.DateTimeFormat {
	return new Intl.DateTimeFormat(formatLocale(language), { calendar: 'gregory', ...options });
}

export function formatDate(value: Date, options: Intl.DateTimeFormatOptions = {}): string {
	return value.toLocaleDateString(formatLocale(), { calendar: 'gregory', ...options });
}

export function formatDateTime(value: Date): string {
	return value.toLocaleString(formatLocale(), { calendar: 'gregory' });
}

export function formatTime(value: Date): string {
	return value.toLocaleTimeString(formatLocale(), { hour: '2-digit', minute: '2-digit' });
}

export function formatYears(years: readonly (number | string)[]): string {
	return years.join(locale === 'zh' ? '、' : ', ');
}
