import type { Note } from '@r2-webdav/shared-types';
import { locale } from '../i18n';
import { noteSort } from './store';

let collatorLocale = '';
let noteTitleCollator: Intl.Collator | null = null;

function titleCollator(): Intl.Collator {
	const nextLocale = locale === 'zh' ? 'zh-CN' : 'en';
	if (!noteTitleCollator || collatorLocale !== nextLocale) {
		collatorLocale = nextLocale;
		noteTitleCollator = new Intl.Collator(nextLocale, { numeric: true, sensitivity: 'base' });
	}
	return noteTitleCollator;
}

export function sortNotes(items: Note[]): void {
	const collator = titleCollator();
	const parsedDates = new Map<string, number>();
	const timestamp = (value: string): number => {
		const cached = parsedDates.get(value);
		if (cached !== undefined) return cached;
		const parsed = Date.parse(value);
		parsedDates.set(value, parsed);
		return parsed;
	};
	items.sort((left, right) => {
		const pinned = Number(right.pinned) - Number(left.pinned);
		if (pinned) return pinned;
		switch (noteSort) {
			case 'name-asc':
				return collator.compare(left.title, right.title);
			case 'name-desc':
				return collator.compare(right.title, left.title);
			case 'modified-asc':
				return timestamp(left.updatedAt) - timestamp(right.updatedAt);
			case 'created-desc':
				return timestamp(right.createdAt) - timestamp(left.createdAt);
			case 'created-asc':
				return timestamp(left.createdAt) - timestamp(right.createdAt);
			default:
				return timestamp(right.updatedAt) - timestamp(left.updatedAt);
		}
	});
}
