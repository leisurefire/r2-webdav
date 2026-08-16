import { describe, expect, it } from 'vitest';
import { calendarDateRangeLabel, chinaCalendarDay, isoWeekNumber, startOfCalendarWeek } from './calendarDates';

describe('calendar date helpers', () => {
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
});
