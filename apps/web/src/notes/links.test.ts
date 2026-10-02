import type { Note, NoteFolder, NotePage } from '@r2-webdav/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import {
	MAX_NOTE_LINK_INDEX_TITLES,
	loadActiveNoteLinkIndex,
	normalizeWikiNoteTarget,
	noteWikiPath,
	resetNoteLinkIndex,
	resolveWikiNote,
} from './links';

afterEach(() => {
	vi.restoreAllMocks();
	resetNoteLinkIndex();
});

const stamp = '2026-01-01T00:00:00.000Z';
const note = (id: string, title: string, folderId: string | null = null): Note => ({
	id,
	title,
	content: '',
	pinned: false,
	archived: false,
	createdAt: stamp,
	updatedAt: stamp,
	accessedAt: stamp,
	folderId,
});

const folders: NoteFolder[] = [
	{ id: 'f1', name: 'Work', parentId: null, noteCount: 1, createdAt: stamp, updatedAt: stamp },
	{ id: 'f2', name: 'Archive', parentId: null, noteCount: 1, createdAt: stamp, updatedAt: stamp },
];

describe('note wiki links', () => {
	it('bounds missing-title caches and keeps recently followed titles', async () => {
		const list = vi
			.spyOn(api, 'notesByTitle')
			.mockResolvedValue({ items: [], page: 1, pageSize: 50, total: 0, hasMore: false });
		for (let index = 0; index < MAX_NOTE_LINK_INDEX_TITLES; index += 1) await loadActiveNoteLinkIndex(`Title ${index}`);
		await loadActiveNoteLinkIndex('Title 0');
		await loadActiveNoteLinkIndex('Another title');
		list.mockClear();
		await loadActiveNoteLinkIndex('Title 0');
		expect(list).not.toHaveBeenCalled();
		await loadActiveNoteLinkIndex('Title 1');
		expect(list).toHaveBeenCalledOnce();
	});

	it('evicts older title groups before cached note rows exceed the global limit', async () => {
		const list = vi.spyOn(api, 'notesByTitle').mockImplementation(async (title, page = 1) => ({
			items: Array.from({ length: 50 }, (_, offset) =>
				note(`00000000-0000-4000-8000-${String((page - 1) * 50 + offset).padStart(12, '0')}`, title),
			),
			page,
			pageSize: 50,
			total: 10_050,
			hasMore: page < 201,
		}));
		await loadActiveNoteLinkIndex('First');
		await loadActiveNoteLinkIndex('Second');
		list.mockClear();
		await loadActiveNoteLinkIndex('Second');
		expect(list).not.toHaveBeenCalled();
		await loadActiveNoteLinkIndex('First');
		expect(list).toHaveBeenCalledTimes(201);
	});

	it('does not replace a new session link index with a pending old response', async () => {
		let resolveOld!: (value: NotePage) => void;
		const oldResponse = new Promise<NotePage>((resolve) => {
			resolveOld = resolve;
		});
		const old = note('00000000-0000-4000-8000-000000000001', 'Shared title');
		const current = note('00000000-0000-4000-8000-000000000002', 'Shared title');
		const page = (item: Note): NotePage => ({ items: [item], page: 1, pageSize: 50, total: 1, hasMore: false });
		const list = vi.spyOn(api, 'notesByTitle').mockReturnValueOnce(oldResponse);
		const pending = loadActiveNoteLinkIndex('Shared title');
		resetNoteLinkIndex();
		list.mockResolvedValueOnce(page(current));
		await expect(loadActiveNoteLinkIndex('Shared title')).resolves.toEqual([current]);
		resolveOld(page(old));
		await pending;
		await expect(loadActiveNoteLinkIndex('Shared title')).resolves.toEqual([current]);
		expect(list).toHaveBeenCalledTimes(2);
	});

	it('normalizes encoded Markdown paths', () => {
		expect(normalizeWikiNoteTarget('Work%2FProject%20Plan.md')).toBe('work/project plan');
	});

	it('prefers an exact folder path and otherwise uses the shortest title match', () => {
		const root = note('00000000-0000-4000-8000-000000000001', 'Project Plan');
		const work = note('00000000-0000-4000-8000-000000000002', 'Project Plan', 'f1');
		const archivedFolder = note('00000000-0000-4000-8000-000000000003', 'Project Plan', 'f2');
		const notes = [work, archivedFolder, root];

		expect(noteWikiPath(work, folders)).toBe('Work/Project Plan');
		expect(resolveWikiNote('Work/Project Plan#Next', notes, folders)?.id).toBe(work.id);
		expect(resolveWikiNote('Project Plan', notes, folders)?.id).toBe(root.id);
	});
	it('prefers later exact paths over earlier title matches and orders equal-depth fallbacks', () => {
		const work = note('work', 'Plan', 'f1');
		const archive = note('archive', 'Plan', 'f2');
		const root = note('root', 'Plan');
		expect(resolveWikiNote('Work/Plan', [root, archive, work], folders)).toBe(work);
		expect(resolveWikiNote('Missing/Plan', [work, archive], folders)).toBe(archive);
		expect(resolveWikiNote('Missing/Plan', [archive, work, root], folders)).toBe(root);
		expect(resolveWikiNote('Missing', [root, archive, work], folders)).toBeUndefined();
	});
});
