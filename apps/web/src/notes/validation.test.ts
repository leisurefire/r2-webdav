/** @vitest-environment jsdom */

import type { Note, NoteFolder, NotePage } from '@r2-webdav/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { toast } from '../shell';
import { optimisticallyUpdateNote } from './scope';
import { MAX_NOTE_MUTATION_BYTES, normalizeNote, normalizeNoteFolders, noteMutationRequestFits } from './validation';

// Validation should report the rejected edit without leaving a live toast/timer
// for the jsdom environment to tear down after its globals have been removed.
vi.mock('../shell', () => ({ pageFromPath: () => 'notes', toast: vi.fn(), errorMessage: String }));

const timestamp = '2026-08-29T00:00:00.000Z';

function folder(id: string, parentId: string | null = null): NoteFolder {
	return { id, name: id, parentId, noteCount: 0, createdAt: timestamp, updatedAt: timestamp };
}

describe('note runtime validation', () => {
	it('rejects control labels, oversized folder arrays, orphan parents, and cycles', () => {
		const a = '00000000-0000-4000-8000-000000000001';
		const b = '00000000-0000-4000-8000-000000000002';
		expect(normalizeNoteFolders([folder(a), folder(b, a)])).toHaveLength(2);
		expect(normalizeNoteFolders([{ ...folder(a), name: `bad${String.fromCharCode(0x80)}` }])).toBeNull();
		expect(normalizeNoteFolders([folder(a, b)])).toBeNull();
		expect(normalizeNoteFolders([folder(a, b), folder(b, a)])).toBeNull();
		expect(normalizeNoteFolders(Array(5_001).fill(folder(a)))).toBeNull();
		const deep = Array.from({ length: 101 }, (_, index) => {
			const id = `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
			const parentId = index ? `10000000-0000-4000-8000-${String(index - 1).padStart(12, '0')}` : null;
			return folder(id, parentId);
		});
		expect(normalizeNoteFolders(deep.slice(0, 100))).toHaveLength(100);
		expect(normalizeNoteFolders(deep)).toBeNull();
		expect(
			normalizeNoteFolders([
				{ ...folder(a), name: 'I' },
				{ ...folder(b), name: 'ı' },
			]),
		).toHaveLength(2);

		const note: Note = {
			id: a,
			title: `bad\ntitle`,
			content: 'body\ncontent remains valid',
			pinned: false,
			archived: false,
			folderId: null,
			createdAt: timestamp,
			updatedAt: timestamp,
			accessedAt: timestamp,
		};
		expect(normalizeNote(note)).toBeNull();
		expect(normalizeNote({ ...note, title: 'Valid title' })?.content).toContain('\n');
	});

	it('rejects a boundary mutation before optimistic UI when its version envelope exceeds 2 MiB', () => {
		const maxFittingLength = (withVersion: boolean): number => {
			let low = 0;
			let high = MAX_NOTE_MUTATION_BYTES;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				const request = {
					content: 'x'.repeat(middle),
					...(withVersion ? { expectedUpdatedAt: timestamp } : {}),
				};
				if (noteMutationRequestFits(request)) low = middle;
				else high = middle - 1;
			}
			return low;
		};
		const length = maxFittingLength(false);
		expect(length).toBeGreaterThan(maxFittingLength(true));
		const note: Note = {
			id: '00000000-0000-4000-8000-000000000001',
			title: 'Draft',
			content: 'before',
			pinned: false,
			archived: false,
			folderId: null,
			createdAt: timestamp,
			updatedAt: timestamp,
			accessedAt: timestamp,
		};
		const page: NotePage = { items: [note], page: 1, pageSize: 50, total: 1, hasMore: false };
		const oversizedWithVersion = 'x'.repeat(length);
		expect(noteMutationRequestFits({ content: oversizedWithVersion })).toBe(true);
		expect(noteMutationRequestFits({ content: oversizedWithVersion, expectedUpdatedAt: timestamp })).toBe(false);
		expect(optimisticallyUpdateNote(page, note, { content: oversizedWithVersion })).toBe(false);
		expect(note.content).toBe('before');
		expect(toast).toHaveBeenCalledWith(
			'This edit exceeds the 2 MiB note request limit. Reduce the note before saving additional changes.',
		);
	});
});
