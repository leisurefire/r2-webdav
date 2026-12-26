import type { CalendarEvent } from '@r2-webdav/shared-types';
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', {
	getItem: () => null,
	setItem: () => undefined,
	removeItem: () => undefined,
});
vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', {
	documentElement: { lang: '' },
	querySelector: () => null,
	addEventListener: () => undefined,
});
const { calendarAiContext, calendarAiSnapshot, parseCalendarAiPlan } = await import('./calendarAi');

const event: CalendarEvent = {
	uid: 'existing-1',
	title: 'Project review',
	start: '2026-08-10T07:00:00.000Z',
	end: '2026-08-10T08:00:00.000Z',
	allDay: false,
	calendarId: 'default',
};

describe('parseCalendarAiPlan', () => {
	it('only accepts actions on UIDs that were actually sent, and prioritizes nearby dates', () => {
		const old = Array.from({ length: 125 }, (_, index) => ({
			...event,
			uid: 'old-' + index,
			start: '1999-01-01T00:00:00Z',
		}));
		const current = { ...event, start: new Date().toISOString() };
		const snapshot = calendarAiSnapshot([...old, current], {
			id: 'default',
			displayName: 'Calendar',
			color: '#000',
			ctag: '1',
		});
		expect(snapshot.events).toContain(current);
		expect(snapshot.events.length).toBe(120);
		const omitted = old.find((item) => !snapshot.events.includes(item))!;
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({ operations: [{ action: 'delete', uid: omitted.uid }] }),
				snapshot.events,
				'default',
			),
		).toThrow(/not in the calendar/);
	});

	it('rejects unzoned dates and unsupported or empty changes', () => {
		for (const changes of [{ start: '2026-08-10T07:30' }, { recurrence: 'yearly' }, {}]) {
			expect(() =>
				parseCalendarAiPlan(
					JSON.stringify({ operations: [{ action: 'update', uid: event.uid, changes }] }),
					[event],
					'default',
				),
			).toThrow();
		}
	});
	it('limits context and mutations to the target calendar even when cached UIDs overlap', () => {
		const foreign = { ...event, calendarId: 'work', title: 'Private work event', uid: 'work-only' };
		const context = calendarAiContext([event, foreign], {
			id: 'default',
			displayName: 'Calendar',
			color: '#000000',
			ctag: '1',
		});
		expect(context).toContain(event.title);
		expect(context).not.toContain(foreign.title);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({ operations: [{ action: 'delete', uid: foreign.uid }] }),
				[event, foreign],
				'default',
			),
		).toThrow(/not in the calendar/);
		const plan = parseCalendarAiPlan(
			JSON.stringify({ operations: [{ action: 'update', uid: event.uid, changes: { title: 'Renamed' } }] }),
			[{ ...foreign, uid: event.uid, resourceName: 'work.ics' }, event],
			'default',
		);
		expect(plan.operations[0]?.event.calendarId).toBe('default');
	});

	it('bounds long event descriptions within the AI context limit', () => {
		const context = calendarAiContext(
			Array.from({ length: 120 }, (_, index) => ({
				...event,
				uid: `event-${index}`,
				title: `Event ${index}${'t'.repeat(2_000)}`,
				description: 'd'.repeat(20_000),
				location: 'l'.repeat(5_000),
			})),
			{ id: 'default', displayName: 'Calendar', color: '#000', ctag: '1' },
		);
		expect(context.length).toBeLessThanOrEqual(100_000);
		const json = context.slice(context.indexOf('[', context.indexOf('Existing events JSON:')));
		const rows = JSON.parse(json) as Array<{ title: string; description: string; location: string }>;
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.length).toBeLessThan(120);
		expect(rows[0]?.title.length).toBe(1_000);
		expect(rows[0]?.description.length).toBe(4_000);
		expect(rows[0]?.location.length).toBe(1_000);
	});
	it('normalizes a fenced create/update/delete plan', () => {
		const plan = parseCalendarAiPlan(
			'```json\n' +
				JSON.stringify({
					summary: 'Move the review and add focus time.',
					operations: [
						{
							action: 'update',
							uid: event.uid,
							changes: { start: '2026-08-10T08:00:00+00:00', end: '2026-08-10T09:00:00+00:00' },
						},
						{
							action: 'create',
							event: { title: 'Focus time', start: '2026-08-11T01:00:00Z', end: '2026-08-11T03:00:00Z', allDay: false },
						},
					],
				}) +
				'\n```',
			[event],
			'default',
		);
		expect(plan.operations).toHaveLength(2);
		expect(plan.operations[0]).toMatchObject({
			action: 'update',
			uid: 'existing-1',
			event: { title: 'Project review', start: '2026-08-10T08:00:00.000Z' },
		});
		expect(plan.operations[1]).toMatchObject({
			action: 'create',
			event: { title: 'Focus time', calendarId: 'default' },
		});
	});

	it('rejects unknown UIDs and invalid ranges', () => {
		expect(() =>
			parseCalendarAiPlan(JSON.stringify({ operations: [{ action: 'delete', uid: 'invented' }] }), [event], 'default'),
		).toThrow(/not in the calendar/);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [
						{
							action: 'create',
							event: { title: 'Broken', start: '2026-08-10T10:00:00Z', end: '2026-08-10T09:00:00Z' },
						},
					],
				}),
				[event],
				'default',
			),
		).toThrow(/end after/);
	});

	it('rejects duplicate mutations and oversized plans', () => {
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [
						{ action: 'update', uid: event.uid, changes: { title: 'First' } },
						{ action: 'delete', uid: event.uid },
					],
				}),
				[event],
				'default',
			),
		).toThrow(/twice/);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({ operations: Array.from({ length: 21 }, () => ({ action: 'create' })) }),
				[event],
				'default',
			),
		).toThrow(/at most 20/);
	});

	it('matches opaque UIDs exactly and rejects cross-resource ambiguity', () => {
		const opaque = { ...event, uid: ' 第三方 UID ', resourceName: 'first.ics' };
		expect(
			parseCalendarAiPlan(JSON.stringify({ operations: [{ action: 'delete', uid: opaque.uid }] }), [opaque], 'default')
				.operations[0],
		).toMatchObject({ action: 'delete', uid: opaque.uid });
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({ operations: [{ action: 'delete', uid: opaque.uid }] }),
				[opaque, { ...opaque, resourceName: 'second.ics' }],
				'default',
			),
		).toThrow(/ambiguous/);
	});

	it('rejects event fields that the calendar API would reject', () => {
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [
						{
							action: 'create',
							event: {
								title: 'x'.repeat(201),
								start: '2026-08-10T10:00:00Z',
								end: '2026-08-10T11:00:00Z',
							},
						},
					],
				}),
				[event],
				'default',
			),
		).toThrow(/valid title/);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [{ action: 'update', uid: event.uid, changes: { location: 'x'.repeat(501) } }],
				}),
				[event],
				'default',
			),
		).toThrow(/location cannot exceed 500/);
	});

	it('updates the series start without stretching a recurring occurrence', () => {
		const occurrence: CalendarEvent = {
			...event,
			uid: 'birthday-1',
			start: '2026-08-10T00:00:00.000Z',
			end: '2026-08-11T00:00:00.000Z',
			seriesStart: '2020-08-10T00:00:00.000Z',
			recurrence: 'yearly',
		};
		const plan = parseCalendarAiPlan(
			JSON.stringify({ operations: [{ action: 'update', uid: occurrence.uid, changes: { title: 'Birthday' } }] }),
			[occurrence],
			'default',
		);
		expect(plan.operations[0]).toMatchObject({
			action: 'update',
			event: {
				start: '2020-08-10T00:00:00.000Z',
				end: '2020-08-11T00:00:00.000Z',
			},
		});
	});
});
