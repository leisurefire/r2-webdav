import {
	NOTE_SEARCH_PAGE_SIZE,
	NOTE_SEARCH_CONTEXT,
	NOTE_SEARCH_EXCERPT_SIZE,
	NOTE_SEARCH_QUERY_LIMIT,
	isRecord,
	isUuid,
	type Note,
	type NoteSearchPage,
	type NoteSearchResult,
} from '@r2-webdav/shared-types';
import { validNoteLabel } from './validation';

export function validNoteSearchQuery(value: string): boolean {
	return !!value.trim() && validNoteLabel(value.trim(), NOTE_SEARCH_QUERY_LIMIT);
}

/** Search the current in-memory view, including edits still waiting to sync. */
export function searchNotePage(notes: readonly Note[], query: string, page = 1): NoteSearchPage {
	const key = query.trim().toLowerCase();
	const pageSize = NOTE_SEARCH_PAGE_SIZE;
	const offset = (page - 1) * pageSize;
	const items: NoteSearchResult[] = [];
	let total = 0;
	for (const note of notes) {
		const body = note.content.toLowerCase().indexOf(key);
		if (body < 0 && !note.title.toLowerCase().includes(key)) continue;
		total++;
		if (total <= offset || items.length >= pageSize) continue;
		const { id, title, folderId, archived, pinned } = note;
		let start = Math.max(0, body - NOTE_SEARCH_CONTEXT);
		if (start && /[\uDC00-\uDFFF]/.test(note.content[start])) start--;
		const excerpt = note.content.slice(start, start + NOTE_SEARCH_EXCERPT_SIZE).replace(/[\uD800-\uDBFF]$/, '');
		items.push({ id, title, folderId, archived, pinned, excerpt });
	}
	return { items, page, pageSize, total, hasMore: offset + items.length < total };
}

export function isNoteSearchPage(value: unknown, page: number): value is NoteSearchPage {
	if (
		!isRecord(value) ||
		!Array.isArray(value.items) ||
		value.items.length > NOTE_SEARCH_PAGE_SIZE ||
		value.page !== page ||
		value.pageSize !== NOTE_SEARCH_PAGE_SIZE ||
		typeof value.total !== 'number' ||
		!Number.isSafeInteger(value.total) ||
		value.total < 0 ||
		typeof value.hasMore !== 'boolean'
	)
		return false;
	const start = (page - 1) * NOTE_SEARCH_PAGE_SIZE;
	if (
		value.items.length !== Math.min(NOTE_SEARCH_PAGE_SIZE, Math.max(0, value.total - start)) ||
		value.hasMore !== value.total > start + value.items.length
	)
		return false;
	const ids = new Set<string>();
	for (const row of value.items) {
		if (
			!isRecord(row) ||
			!isUuid(row.id) ||
			ids.has(row.id) ||
			!validNoteLabel(row.title, 200) ||
			typeof row.excerpt !== 'string' ||
			row.excerpt.length > NOTE_SEARCH_EXCERPT_SIZE * 2 ||
			typeof row.archived !== 'boolean' ||
			typeof row.pinned !== 'boolean' ||
			(row.folderId != null && !isUuid(row.folderId))
		)
			return false;
		ids.add(row.id);
	}
	return true;
}
