import { expect, it } from 'vitest';
import { monthPreview } from './calendarMonth';

it('reserves space for the agenda only when the day overflows', () => {
	expect(monthPreview(0, 3, false)).toEqual({ visible: 0, remaining: 0 });
	expect(monthPreview(3, 3, false)).toEqual({ visible: 3, remaining: 0 });
	expect(monthPreview(3, 3, true)).toEqual({ visible: 1, remaining: 2 });
	expect(monthPreview(2, 3, true)).toEqual({ visible: 2, remaining: 0 });
	expect(monthPreview(7, 1, true)).toEqual({ visible: 0, remaining: 7 });
	expect(monthPreview(5000, 8, false)).toEqual({ visible: 4, remaining: 4996 });
	expect(monthPreview(1, 0, false)).toEqual({ visible: 0, remaining: 1 });
});
