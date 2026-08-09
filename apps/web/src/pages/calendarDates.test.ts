import { describe, expect, it } from 'vitest';
import { chinaCalendarDay, isoWeekNumber, startOfCalendarWeek } from './calendarDates';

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

	it('distinguishes 2026 holidays from adjusted workdays', () => {
		expect(chinaCalendarDay(new Date(2026, 1, 15))).toMatchObject({ nameZh: '春节', kind: 'holiday' });
		expect(chinaCalendarDay(new Date(2026, 1, 14))).toMatchObject({ nameZh: '调休上班', kind: 'workday' });
		expect(chinaCalendarDay(new Date(2026, 1, 24))).toBeNull();
	});
});
