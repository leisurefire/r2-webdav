import { describe, expect, it } from 'vitest';
import type { Note, NoteFolder } from '@r2-webdav/shared-types';
import {
	buildNoteFolderTree,
	canCreateNoteFolder,
	canMoveNoteFolder,
	flattenNoteFolderTree,
	groupNotesByFolder,
	noteFolderDescendantIds,
	noteFolderPath,
} from './folderTree';

function folder(id: string, name: string, parentId: string | null = null): NoteFolder {
	return { id, name, parentId, noteCount: 0, createdAt: '', updatedAt: '' };
}

const folders = [folder('a', 'A'), folder('b', 'B', 'a'), folder('c', 'C', 'b'), folder('d', 'D')];

describe('note folder tree', () => {
	it('builds nested folders and preserves their path', () => {
		const tree = buildNoteFolderTree(folders);
		expect(tree.map((node) => node.folder.id)).toEqual(['a', 'd']);
		expect(flattenNoteFolderTree(tree).map((node) => node.folder.id)).toEqual(['a', 'b', 'c', 'd']);
		expect(noteFolderPath(folders, 'c').map((item) => item.name)).toEqual(['A', 'B', 'C']);
	});

	it('rejects self and descendant destinations', () => {
		expect([...noteFolderDescendantIds(folders, 'a')]).toEqual(expect.arrayContaining(['b', 'c']));
		expect(canMoveNoteFolder(folders, 'a', 'a')).toBe(false);
		expect(canMoveNoteFolder(folders, 'a', 'c')).toBe(false);
		expect(canMoveNoteFolder(folders, 'c', 'a')).toBe(true);
		expect(canMoveNoteFolder(folders, 'c', null)).toBe(true);
	});

	it('keeps create and subtree moves within the 100-level server invariant', () => {
		const destination = Array.from({ length: 60 }, (_, index) =>
			folder(`destination-${index}`, `Destination ${index}`, index ? `destination-${index - 1}` : null),
		);
		const source = Array.from({ length: 41 }, (_, index) =>
			folder(`source-${index}`, `Source ${index}`, index ? `source-${index - 1}` : null),
		);
		const bounded = [...destination, ...source];
		expect(canMoveNoteFolder(bounded, 'source-0', 'destination-59')).toBe(false);
		expect(canMoveNoteFolder(bounded, 'source-1', 'destination-59')).toBe(true);
		expect(canCreateNoteFolder(destination, 'destination-59')).toBe(true);
		const depth100 = [
			...destination,
			...Array.from({ length: 40 }, (_, index) =>
				folder(`tail-${index}`, `Tail ${index}`, index ? `tail-${index - 1}` : 'destination-59'),
			),
		];
		expect(canCreateNoteFolder(depth100, 'tail-39')).toBe(false);
	});

	it('keeps orphaned and cyclic data reachable at the root', () => {
		const malformed = [folder('orphan', 'Orphan', 'missing'), folder('x', 'X', 'y'), folder('y', 'Y', 'x')];
		const ids = flattenNoteFolderTree(buildNoteFolderTree(malformed)).map((node) => node.folder.id);
		expect(ids).toEqual(expect.arrayContaining(['orphan', 'x', 'y']));
	});

	it('builds the maximum accepted parent chain without rebuilding the folder index for every node', () => {
		const large = Array.from({ length: 100 }, (_, index) =>
			folder(`folder-${index}`, `Folder ${index}`, index ? `folder-${index - 1}` : null),
		);
		const tree = buildNoteFolderTree(large);
		expect(tree).toHaveLength(1);
		let node = tree[0];
		for (let index = 1; index < large.length; index += 1) {
			expect(node.children).toHaveLength(1);
			node = node.children[0];
		}
		expect(node.folder.id).toBe('folder-99');
	});

	it('groups notes by effective folder in one pass and heals orphans to root', () => {
		const makeNote = (id: string, folderId: string | null, archived = false): Note => ({
			id,
			title: id,
			content: '',
			pinned: false,
			archived,
			folderId,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			accessedAt: '2026-01-01T00:00:00.000Z',
		});
		const grouped = groupNotesByFolder(
			[makeNote('root', null), makeNote('nested', 'a'), makeNote('orphan', 'missing'), makeNote('old', 'a', true)],
			folders,
		);
		expect(grouped.get(null)?.map((note) => note.id)).toEqual(['root', 'orphan']);
		expect(grouped.get('a')?.map((note) => note.id)).toEqual(['nested']);
	});
});
