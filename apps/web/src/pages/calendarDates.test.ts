import { describe, expect, it } from 'vitest';
import {
	calendarDateRangeLabel,
	calendarGridNavigationDate,
	chinaCalendarDay,
	isoWeekNumber,
	lunarDate,
	lunarDatePreview,
	lunarRangeLabel,
	startOfCalendarWeek,
} from './calendarDates';

describe('calendar date helpers', () => {
	it('uses numbered Chinese lunar months, leap months and stem-branch years in English', () => {
		const winter = new Date(2026, 11, 12);
		expect(lunarDate(winter, 'zh').full).toBe('农历冬月初四');
		expect(lunarDate(winter, 'en').full).toBe('Lunar month 11, day 4');
		expect(lunarDatePreview(winter, 'en')).toContain('Bing-Wu (Year of the Horse)');
		expect(lunarDatePreview(new Date(2026, 1, 16), 'en')).toContain('Yi-Si (Year of the Snake)');
		expect(lunarDate(new Date(2025, 6, 25), 'en')).toMatchObject({
			short: 'Leap month 6',
			full: 'Leap lunar month 6, day 1',
		});
		expect(lunarRangeLabel(new Date(2025, 6, 24), new Date(2025, 6, 26), 'en', true)).toBe(
			'Lunar month 6 to leap month 6',
		);
		expect(lunarRangeLabel(new Date(2026, 11, 1), new Date(2026, 11, 31), 'en', true)).toBe('Lunar months 10–11');
		expect(lunarRangeLabel(new Date(2026, 1, 16), new Date(2026, 1, 17), 'en', false)).toBe(
			'Lunar month 12, day 29 – month 1, day 1',
		);
	});

	it('localizes seasonal and festival names while preserving Chinese observances', () => {
		expect(lunarDate(new Date(2026, 11, 22), 'en').short).toBe('Winter Solstice');
		expect(lunarDate(new Date(2026, 1, 17), 'en').short).toBe('Spring Festival');
		expect(lunarDate(new Date(2026, 1, 17), 'zh').full).toBe('农历正月初一 · 春节');
		expect(lunarDate(new Date(2026, 8, 25), 'en').short).toBe('Mid-Autumn Festival');
		expect(lunarDate(new Date(2026, 11, 25), 'en').short).toBe('Christmas Day');
	});
	it('starts weeks on Monday by default or Sunday when configured', () => {
		const wednesday = new Date(2026, 7, 12);
		expect(startOfCalendarWeek(wednesday, 1).getDate()).toBe(10);
		expect(startOfCalendarWeek(wednesday, 0).getDate()).toBe(9);
	});

	it('calculates the ISO week shown in the calendar header', () => {
		expect(isoWeekNumber(new Date(2026, 7, 10))).toBe(33);
		expect(isoWeekNumber(new Date(2026, 0, 1))).toBe(1);
	});

	it('formats calendar ranges without hiding their day boundaries', () => {
		expect(calendarDateRangeLabel(new Date(2026, 7, 10), new Date(2026, 7, 16), 'zh')).toBe('2026年8月10日 – 16日');
		expect(calendarDateRangeLabel(new Date(2026, 7, 31), new Date(2026, 8, 6), 'en')).toBe('Aug 31 – Sep 6, 2026');
		expect(calendarDateRangeLabel(new Date(2025, 11, 29), new Date(2026, 0, 4), 'zh')).toBe(
			'2025年12月29日 – 2026年1月4日',
		);
	});

	it('distinguishes 2026 holidays from adjusted workdays', () => {
		expect(chinaCalendarDay(new Date(2026, 1, 15))).toMatchObject({ nameZh: '春节', kind: 'holiday' });
		expect(chinaCalendarDay(new Date(2026, 1, 14))).toMatchObject({ nameZh: '调休上班', kind: 'workday' });
		expect(chinaCalendarDay(new Date(2026, 1, 24))).toBeNull();
	});

	it('navigates calendar grids by day, week, row edge, and clamped month', () => {
		const date = new Date(2026, 2, 31);
		expect(calendarGridNavigationDate(date, 'ArrowDown', 2)).toEqual(new Date(2026, 3, 7));
		expect(calendarGridNavigationDate(date, 'Home', 2)).toEqual(new Date(2026, 2, 29));
		expect(calendarGridNavigationDate(date, 'End', 2)).toEqual(new Date(2026, 3, 4));
		expect(calendarGridNavigationDate(date, 'PageDown', 2)).toEqual(new Date(2026, 3, 30));
		expect(calendarGridNavigationDate(date, 'Enter', 2)).toBeNull();
	});
});
