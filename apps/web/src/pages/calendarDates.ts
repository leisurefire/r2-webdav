import { Solar } from 'lunar-typescript';

export type CalendarWeekStart = 0 | 1;

export type ChinaCalendarDay = {
	nameZh: string;
	nameEn: string;
	kind: 'holiday' | 'workday';
};

const chinaHolidayRanges2026: Array<{
	from: string;
	to: string;
	nameZh: string;
	nameEn: string;
}> = [
	{ from: '2026-01-01', to: '2026-01-03', nameZh: '元旦', nameEn: "New Year's Day" },
	{ from: '2026-02-15', to: '2026-02-23', nameZh: '春节', nameEn: 'Spring Festival' },
	{ from: '2026-04-04', to: '2026-04-06', nameZh: '清明节', nameEn: 'Qingming Festival' },
	{ from: '2026-05-01', to: '2026-05-05', nameZh: '劳动节', nameEn: 'Labour Day' },
	{ from: '2026-06-19', to: '2026-06-21', nameZh: '端午节', nameEn: 'Dragon Boat Festival' },
	{ from: '2026-09-25', to: '2026-09-27', nameZh: '中秋节', nameEn: 'Mid-Autumn Festival' },
	{ from: '2026-10-01', to: '2026-10-07', nameZh: '国庆节', nameEn: 'National Day' },
];

const chinaWorkdays2026 = new Set(['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10']);

export function inputDate(value: string): string {
	const date = new Date(value);
	const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
	return local.toISOString().slice(0, 16);
}

export function lunarDate(date: Date): { short: string; full: string } {
	const solar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate());
	const lunar = solar.getLunar();
	const festival = [...solar.getFestivals(), ...lunar.getFestivals()][0];
	const jieQi = lunar.getJieQi();
	const day = lunar.getDayInChinese();
	const month = `${lunar.getMonthInChinese()}月`;
	return {
		short: festival || jieQi || (lunar.getDay() === 1 ? month : day),
		full: `农历${month}${day}${festival ? ` · ${festival}` : jieQi ? ` · ${jieQi}` : ''}`,
	};
}

export function lunarMonthName(date: Date): string {
	const lunar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate()).getLunar();
	return `${lunar.getMonthInChinese()}月`;
}

export function calendarDateRangeLabel(start: Date, end: Date, locale: 'en' | 'zh'): string {
	if (locale === 'zh') {
		const startLabel = `${start.getFullYear()}年${start.getMonth() + 1}月${start.getDate()}日`;
		if (start.getFullYear() !== end.getFullYear())
			return `${startLabel} – ${end.getFullYear()}年${end.getMonth() + 1}月${end.getDate()}日`;
		if (start.getMonth() !== end.getMonth()) return `${startLabel} – ${end.getMonth() + 1}月${end.getDate()}日`;
		return `${startLabel} – ${end.getDate()}日`;
	}
	const month = (date: Date) => date.toLocaleDateString('en', { month: 'short' });
	if (start.getFullYear() !== end.getFullYear())
		return `${month(start)} ${start.getDate()}, ${start.getFullYear()} – ${month(end)} ${end.getDate()}, ${end.getFullYear()}`;
	if (start.getMonth() !== end.getMonth())
		return `${month(start)} ${start.getDate()} – ${month(end)} ${end.getDate()}, ${end.getFullYear()}`;
	return `${month(start)} ${start.getDate()}–${end.getDate()}, ${end.getFullYear()}`;
}

export function startOfCalendarWeek(date: Date, weekStartsOn: CalendarWeekStart): Date {
	const result = new Date(date);
	const offset = (result.getDay() - weekStartsOn + 7) % 7;
	result.setDate(result.getDate() - offset);
	result.setHours(0, 0, 0, 0);
	return result;
}

export function calendarGridNavigationDate(current: Date, key: string, column: number): Date | null {
	const target = new Date(current);
	const dayOffsets: Record<string, number> = {
		ArrowLeft: -1,
		ArrowRight: 1,
		ArrowUp: -7,
		ArrowDown: 7,
		Home: -column,
		End: 6 - column,
	};
	if (key in dayOffsets) {
		target.setDate(target.getDate() + dayOffsets[key]);
		return target;
	}
	if (key !== 'PageUp' && key !== 'PageDown') return null;
	const day = target.getDate();
	const month = target.getMonth() + (key === 'PageUp' ? -1 : 1);
	target.setDate(1);
	target.setMonth(month);
	const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
	target.setDate(Math.min(day, lastDay));
	return target;
}

/** ISO-8601 week number, used by Chinese calendar clients and independent of locale formatting support. */
export function isoWeekNumber(date: Date): number {
	const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
	const day = target.getUTCDay() || 7;
	target.setUTCDate(target.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
	return Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

export function chinaCalendarDay(date: Date): ChinaCalendarDay | null {
	const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
	if (chinaWorkdays2026.has(key)) return { nameZh: '调休上班', nameEn: 'Adjusted workday', kind: 'workday' };
	const holiday = chinaHolidayRanges2026.find(({ from, to }) => key >= from && key <= to);
	return holiday ? { nameZh: holiday.nameZh, nameEn: holiday.nameEn, kind: 'holiday' } : null;
}
