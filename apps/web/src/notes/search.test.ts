import { describe, expect, it } from 'vitest';
import { type Note, NOTE_SEARCH_QUERY_LIMIT } from '@r2-webdav/shared-types';
import { isNoteSearchPage, searchNotePage, validNoteSearchQuery } from './search';

const note: Note = {
	id: '11111111-1111-4111-8111-111111111111',
	title: 'Day one',
	content: 'A'.repeat(30) + '🌍' + 'b'.repeat(13) + '进度%_' + '中'.repeat(230),
	archived: false,
	pinned: true,
	createdAt: '',
	updatedAt: '',
	accessedAt: '',
};

describe('note search', () => {
	it('matches literal text and returns a bounded preview with complete characters', () => {
		const page = searchNotePage([note], '进度%_');
		expect(isNoteSearchPage(page, 1)).toBe(true);
		expect(page.items[0].excerpt.startsWith('🌍')).toBe(true);
		expect(page.items[0].excerpt).toContain('进度%_');
		expect(page.items[0]).not.toHaveProperty('content');
		expect(searchNotePage([note], 'DAY ONE').total).toBe(1);
		expect(searchNotePage([note], 'a%').total).toBe(0);
	});
	it('rejects mismatched pages, repeated rows and malformed results', () => {
		const page = searchNotePage([note], 'DAY ONE');
		expect(isNoteSearchPage(page, 2)).toBe(false);
		expect(isNoteSearchPage({ ...page, hasMore: true }, 1)).toBe(false);
		expect(isNoteSearchPage({ ...page, total: 2, items: [...page.items, ...page.items] }, 1)).toBe(false);
		expect(isNoteSearchPage({ ...page, items: [{ ...page.items[0], excerpt: 123 }] }, 1)).toBe(false);
		expect(isNoteSearchPage({ ...page, items: [{ ...page.items[0], folderId: 'broken' }] }, 1)).toBe(false);
	});
	it('uses the query length and character limits from the notes endpoint', () => {
		expect(validNoteSearchQuery('  ')).toBe(false);
		expect(validNoteSearchQuery('a\u0000b')).toBe(false);
		expect(validNoteSearchQuery('a'.repeat(NOTE_SEARCH_QUERY_LIMIT))).toBe(true);
		expect(validNoteSearchQuery('a'.repeat(NOTE_SEARCH_QUERY_LIMIT + 1))).toBe(false);
	});
});
