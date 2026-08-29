/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { noteCommitState, noteCommitStates } from './commits';
import {
	createNoteFetchBudget,
	fetchNoteScopePages,
	noteCollectionWithinBudget,
	trimRetainedNoteContent,
} from './scope';
import { noteContentLoaded, setNotesData } from './store';

afterEach(() => {
	vi.restoreAllMocks();
	setNotesData(null);
	noteContentLoaded.clear();
	noteCommitStates.clear();
});

describe('note scope pagination bounds', () => {
	it('fails explicitly instead of marking a still-paginated 20k-note scope complete', async () => {
		const timestamp = '2026-08-29T00:00:00.000Z';
		const request = vi.spyOn(api, 'notes').mockImplementation(async (page = 1) => ({
			items: Array.from({ length: 50 }, (_, offset) => {
				const index = (page - 1) * 50 + offset;
				return {
					id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
					title: `Note ${index}`,
					content: '',
					pinned: false,
					archived: false,
					folderId: null,
					createdAt: timestamp,
					updatedAt: timestamp,
					accessedAt: timestamp,
				};
			}),
			page,
			pageSize: 50,
			total: 20_000,
			hasMore: true,
		}));

		await expect(fetchNoteScopePages(null, false)).rejects.toMatchObject({
			status: 413,
			code: 'PAYLOAD_TOO_LARGE',
		});
		expect(request).toHaveBeenCalledTimes(400);
	});

	it('rejects a second large scope on its first page when the global note budget is exhausted', async () => {
		const timestamp = '2026-08-29T00:00:00.000Z';
		const existing = Array.from({ length: 10_000 }, (_, index) => ({
			id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
			title: `Existing ${index}`,
			content: '',
			pinned: false,
			archived: false,
			folderId: null,
			createdAt: timestamp,
			updatedAt: timestamp,
			accessedAt: timestamp,
		}));
		const request = vi.spyOn(api, 'notes').mockResolvedValue({
			items: [],
			page: 1,
			pageSize: 50,
			total: 10_001,
			hasMore: true,
		});

		await expect(
			fetchNoteScopePages('20000000-0000-4000-8000-000000000001', false, createNoteFetchBudget(existing, new Set())),
		).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
		expect(request).toHaveBeenCalledTimes(1);
	});

	it('evicts least-recently-used refetchable bodies while preserving current and pending drafts', () => {
		const timestamp = '2026-08-29T00:00:00.000Z';
		const largeContent = 'x'.repeat(2_000_000);
		const items = Array.from({ length: 9 }, (_, index) => ({
			id: `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
			title: `Loaded ${index}`,
			content: largeContent,
			pinned: false,
			archived: false,
			folderId: null,
			createdAt: timestamp,
			updatedAt: timestamp,
			accessedAt: timestamp,
		}));
		const page = { items, page: 1, pageSize: 50, total: items.length, hasMore: false };
		setNotesData(page);
		items.forEach((note) => noteContentLoaded.add(note.id));
		const pending = noteCommitState(page, items[1]);
		pending.pending = { content: largeContent };

		expect(trimRetainedNoteContent(new Set([items[0].id]))).toBe(true);
		expect(items[0].content).toBe(largeContent);
		expect(items[1].content).toBe(largeContent);
		expect(items.slice(2).some((note) => note.content === '')).toBe(true);
		expect(noteCollectionWithinBudget(items)).toBe(true);
	});
});
