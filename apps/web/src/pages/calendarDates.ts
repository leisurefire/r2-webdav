import { type Lunar, Solar } from 'lunar-typescript';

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

// The calendar library returns Chinese names even when the UI is in English.
const englishObservances: Record<string, string> = {
	立春: 'Start of Spring',
	雨水: 'Rain Water',
	惊蛰: 'Awakening of Insects',
	春分: 'Spring Equinox',
	清明: 'Qingming',
	谷雨: 'Grain Rain',
	立夏: 'Start of Summer',
	小满: 'Grain Buds',
	芒种: 'Grain in Ear',
	夏至: 'Summer Solstice',
	小暑: 'Minor Heat',
	大暑: 'Major Heat',
	立秋: 'Start of Autumn',
	处暑: 'End of Heat',
	白露: 'White Dew',
	秋分: 'Autumn Equinox',
	寒露: 'Cold Dew',
	霜降: 'First Frost',
	立冬: 'Start of Winter',
	小雪: 'Minor Snow',
	大雪: 'Major Snow',
	冬至: 'Winter Solstice',
	小寒: 'Minor Cold',
	大寒: 'Major Cold',
	春节: 'Spring Festival',
	元宵节: 'Lantern Festival',
	龙头节: 'Longtaitou Festival',
	端午节: 'Dragon Boat Festival',
	七夕节: 'Qixi Festival',
	中秋节: 'Mid-Autumn Festival',
	重阳节: 'Double Ninth Festival',
	腊八节: 'Laba Festival',
	除夕: "Lunar New Year's Eve",
	元旦节: "New Year's Day",
	情人节: "Valentine's Day",
	妇女节: "International Women's Day",
	植树节: 'Arbor Day',
	消费者权益日: 'World Consumer Rights Day',
	愚人节: "April Fools' Day",
	劳动节: 'Labour Day',
	青年节: 'Youth Day',
	儿童节: "Children's Day",
	建党节: 'CPC Founding Day',
	建军节: 'Army Day',
	教师节: "Teachers' Day",
	国庆节: 'National Day',
	万圣节前夜: 'Halloween',
	万圣节: "All Saints' Day",
	平安夜: 'Christmas Eve',
	圣诞节: 'Christmas Day',
	全国中小学生安全教育日: 'National School Safety Education Day',
	母亲节: "Mother's Day",
	全国助残日: 'National Disability Awareness Day',
	父亲节: "Father's Day",
	全民国防教育日: 'National Defense Education Day',
	世界住房日: 'World Habitat Day',
	感恩节: 'Thanksgiving',
};

const stems = ['Jia', 'Yi', 'Bing', 'Ding', 'Wu', 'Ji', 'Geng', 'Xin', 'Ren', 'Gui'];
const branches = ['Zi', 'Chou', 'Yin', 'Mao', 'Chen', 'Si', 'Wu', 'Wei', 'Shen', 'You', 'Xu', 'Hai'];
const animals = ['Rat', 'Ox', 'Tiger', 'Rabbit', 'Dragon', 'Snake', 'Horse', 'Goat', 'Monkey', 'Rooster', 'Dog', 'Pig'];

function lunarMonth(month: number): string {
	return month < 0 ? `Leap month ${-month}` : `Month ${month}`;
}

function englishLunarMonth(month: number): string {
	return month < 0 ? `Leap lunar month ${-month}` : `Lunar month ${month}`;
}

function observances(lunar: Lunar): string[] {
	return [...lunar.getSolar().getFestivals(), ...lunar.getFestivals(), lunar.getJieQi()];
}

function chineseLunarDay(lunar: Lunar): string {
	const label = observances(lunar).find(Boolean);
	return lunar.getDayInChinese() + (label ? ` · ${label}` : '');
}

export function lunarDate(date: Date, locale: 'en' | 'zh' = 'zh'): { short: string; full: string } {
	const solar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate());
	const lunar = solar.getLunar();
	const names = observances(lunar);
	if (locale === 'en') {
		const month = lunarMonth(lunar.getMonth());
		const day = `Day ${lunar.getDay()}`;
		const labels = names.map((name) => englishObservances[name]).filter(Boolean);
		return {
			short: labels[0] ?? (lunar.getDay() === 1 ? month : day),
			full: [`${englishLunarMonth(lunar.getMonth())}, day ${lunar.getDay()}`, ...labels].join(' · '),
		};
	}
	const label = names.find(Boolean);
	const day = lunar.getDayInChinese();
	const month = `${lunar.getMonthInChinese()}月`;
	return {
		short: label || (lunar.getDay() === 1 ? month : day),
		full: `农历${month}${day}${label ? ` · ${label}` : ''}`,
	};
}

export function lunarDatePreview(date: Date, locale: 'en' | 'zh'): string {
	const lunar = Solar.fromYmd(date.getFullYear(), date.getMonth() + 1, date.getDate()).getLunar();
	const term = lunar.getJieQi();
	if (locale === 'zh')
		return `农历 · ${lunar.getYearInGanZhi()}年 ${lunar.getMonthInChinese()}月${lunar.getDayInChinese()}${term ? ` · ${term}` : ''}`;
	const branch = lunar.getYearZhiIndex();
	const year = `${stems[lunar.getYearGanIndex()]}-${branches[branch]} (Year of the ${animals[branch]})`;
	return [`${englishLunarMonth(lunar.getMonth())}, day ${lunar.getDay()}`, year, englishObservances[term]]
		.filter(Boolean)
		.join(' · ');
}

export function lunarRangeLabel(start: Date, end: Date, locale: 'en' | 'zh', monthsOnly: boolean): string {
	const from = Solar.fromYmd(start.getFullYear(), start.getMonth() + 1, start.getDate()).getLunar();
	const to = Solar.fromYmd(end.getFullYear(), end.getMonth() + 1, end.getDate()).getLunar();
	const sameMonth = from.getYear() === to.getYear() && from.getMonth() === to.getMonth();
	if (locale === 'zh') {
		const firstMonth = `${from.getMonthInChinese()}月`;
		const lastMonth = `${to.getMonthInChinese()}月`;
		if (!monthsOnly)
			return `农历${firstMonth}${chineseLunarDay(from)} – ${sameMonth ? '' : lastMonth}${chineseLunarDay(to)}`;
		return sameMonth ? `农历${firstMonth}` : `农历${firstMonth} – ${lastMonth}`;
	}
	const first = englishLunarMonth(from.getMonth());
	const last = lunarMonth(to.getMonth()).toLowerCase();
	if (monthsOnly) {
		if (sameMonth) return first;
		if (from.getMonth() > 0 && to.getMonth() > from.getMonth())
			return `Lunar months ${from.getMonth()}–${to.getMonth()}`;
		return `${first} to ${last}`;
	}
	if (sameMonth) return `${first}, days ${from.getDay()}–${to.getDay()}`;
	return `${first}, day ${from.getDay()} – ${last}, day ${to.getDay()}`;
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
