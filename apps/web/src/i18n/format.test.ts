import { afterEach, expect, it, vi } from 'vitest';
import { readLocale, setLocale } from '../i18n';
import { formatDate, formatTime, formatNumber, resolveRegion } from './format';
import { calendarDateRangeLabel } from '../pages/calendarDates';

afterEach(() => {
	vi.unstubAllGlobals();
	setLocale('en');
});

it('selects the first supported language, preserving compatible regional and clock preferences', () => {
	vi.stubGlobal('navigator', { language: 'fr-FR', languages: ['fr-FR', 'en-GB', 'zh-TW'] });
	expect(readLocale()).toBe('en');
	expect(resolveRegion('zh', navigator.languages)).toBe('zh-TW');
	expect(resolveRegion('en', ['bad_tag', 'zh-HK'])).toBe('en-US');
	expect(resolveRegion('zh', ['ja-JP'])).toBe('zh-CN');
	const at = new Date(2026, 7, 31, 17, 15);
	expect(formatTime(at)).toBe('17:15');
	expect(calendarDateRangeLabel(at, new Date(2026, 8, 6), 'en')).toMatch(/^31 Aug – 6 Sept? 2026$/);
	vi.stubGlobal('navigator', { language: 'en-US-u-hc-h23' });
	expect(formatTime(at)).toBe('17:15');
	vi.stubGlobal('navigator', { language: 'en-US' });
	expect(formatTime(at)).toMatch(/05:15\sPM/);
});
it('uses regional dates and numbers without changing timestamps or forcing the browser language', () => {
	vi.stubGlobal('navigator', { language: 'en-IN' });
	const at = new Date(2026, 7, 31, 17, 15);
	const iso = at.toISOString();
	expect(formatNumber(1234567)).toBe('12,34,567');
	expect(formatDate(at)).toBe(at.toLocaleDateString('en-IN'));
	setLocale('zh');
	expect(formatNumber(1234567)).toBe('1,234,567');
	expect(formatDate(at)).toBe(at.toLocaleDateString('zh-CN'));
	expect(at.toISOString()).toBe(iso);
});
