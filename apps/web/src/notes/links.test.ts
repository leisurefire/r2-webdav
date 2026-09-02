import type { Note, NoteFolder } from '@r2-webdav/shared-types';
import { describe, expect, it } from 'vitest';
import { normalizeWikiNoteTarget, noteWikiPath, resolveWikiNote } from './links';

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
});
