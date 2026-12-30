import { bookmarksText } from '../i18n/bookmarks';
import { formatLocale } from '../i18n/format';
import { tryGetLocalStorage } from '../utils/storage';
import type { CollectionView } from '../ui/collectionView';
import type { BookmarkCard } from './model';

const sorts = ['original', 'name-asc', 'name-desc', 'modified-desc', 'modified-asc'] as const;
export type BookmarkSort = (typeof sorts)[number];

export function readBookmarkSort(): BookmarkSort {
	const stored = tryGetLocalStorage('r2_bookmark_sort') as BookmarkSort;
	return sorts.includes(stored) ? stored : 'original';
}

export function bookmarkTools(view: CollectionView, sort: BookmarkSort) {
	return {
		scope: 'bookmark' as const,
		view,
		sort,
		values: sorts,
		viewLabel: bookmarksText('view'),
		sortLabel: bookmarksText('sort'),
		labels: {
			original: bookmarksText('original'),
			'name-asc': bookmarksText('name-asc'),
			'name-desc': bookmarksText('name-desc'),
			'modified-desc': bookmarksText('modified-desc'),
			'modified-asc': bookmarksText('modified-asc'),
		},
	};
}

export function sortedBookmarks(cards: BookmarkCard[], sort: BookmarkSort): BookmarkCard[] {
	if (sort === 'original') return cards;
	const collator = new Intl.Collator(formatLocale(), { numeric: true, sensitivity: 'base' });
	const label = (card: BookmarkCard) => card.title || card.domain || card.url;
	return [...cards].sort((a, b) => {
		if (sort === 'modified-desc' || sort === 'modified-asc') {
			// Backups can omit dates. Keep those entries after all dated links.
			if (!a.dateModified !== !b.dateModified) return a.dateModified ? -1 : 1;
			const byDate = a.dateModified - b.dateModified;
			if (byDate) return sort === 'modified-asc' ? byDate : -byDate;
		}
		const byName = collator.compare(label(a), label(b));
		return sort === 'name-desc' ? -byName : byName;
	});
}
