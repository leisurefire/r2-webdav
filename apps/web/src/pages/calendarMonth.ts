import { calendarText } from '../i18n/calendar';
import { formatNumber } from '../i18n/format';
import { onDisconnect } from '../ui/lifecycle';

// Each row is a 22px chip plus a 2px gap. Reserve one row for the agenda link when needed.
export const MONTH_PREVIEW_LIMIT = 4;

export function monthPreview(count: number, slots: number, holiday: boolean) {
	const available = slots - (holiday ? 1 : 0);
	const visible =
		count <= available && count <= MONTH_PREVIEW_LIMIT
			? count
			: Math.max(0, Math.min(MONTH_PREVIEW_LIMIT, available - 1));
	return { visible, remaining: count - visible };
}

/** The grid uses six equally sized rows. Observe one cell instead of measuring every event. */
export function fitMonthPreviews(surface: HTMLElement): void {
	const grid = surface.querySelector<HTMLElement>('#month-grid');
	const sample = grid?.querySelector<HTMLElement>('.day-events');
	if (!grid || !sample || typeof ResizeObserver === 'undefined') return;
	const buttons = [...grid.querySelectorAll<HTMLElement>('[data-agenda-day]')];
	if (!buttons.length && !grid.querySelector('.holiday-chip')) return;
	let previous = -1;
	const observer = new ResizeObserver(([entry]) => {
		if (!grid.isConnected) return;
		const { width, height } = entry.contentRect;
		const slots = width < 82 || height < 22 ? 0 : Math.floor((height + 2) / 24);
		if (slots === previous) return;
		previous = slots;
		grid.classList.toggle('month-compact', slots === 0);
		for (const button of buttons) {
			const body = button.parentElement!;
			const count = Number(button.dataset.eventCount);
			const holiday = body.querySelector<HTMLElement>('.holiday-chip');
			const { visible, remaining } = monthPreview(count, slots, !!holiday);
			// Preserve the holiday marker next to the date when the agenda uses the only row.
			body.classList.toggle('condensed-holiday', !!holiday && slots < 2);
			body.querySelectorAll<HTMLElement>('.event-chip').forEach((chip, index) => {
				chip.hidden = index >= visible;
			});
			button.hidden = !remaining;
			if (remaining)
				button.textContent =
					slots === 0
						? formatNumber(count)
						: visible
							? calendarText('more', { count: formatNumber(remaining) })
							: calendarText(count === 1 ? 'eventCountOne' : 'eventCount', { count: formatNumber(count) });
		}
	});
	observer.observe(sample);
	onDisconnect(grid, () => observer.disconnect());
}
