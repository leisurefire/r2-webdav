import { normalizeBookmarkHub, type BookmarkHub } from '@r2-webdav/shared-types';
import { describe, expect, it } from 'vitest';
import { buildBookmarkFolderTree } from '../bookmarks/model';

describe('bookmark folder model', () => {
	it('normalizes finite numbers outside the valid Date range', () => {
		const root = buildBookmarkFolderTree(
			{
				version: '1',
				uniqueId: 'bad-date',
				nodes: [{ id: 'bad-date', title: 'Link', url: 'https://example.com', dateModified: 1e308 }],
			},
			{ all: 'All links', untitled: 'Untitled folder' },
		);
		expect(root.links[0]?.dateModified).toBe(0);
		expect(() => new Date(root.links[0]!.dateModified).toLocaleDateString()).not.toThrow();
	});
	it('uses stable node ids and aggregates nested links at the root', () => {
		const hub: BookmarkHub = {
			version: '1',
			uniqueId: 'test',
			nodes: [
				{
					id: 'folder-a',
					title: 'Duplicate',
					dateModified: 0,
					children: [{ id: 'link-a', title: 'A', dateModified: 0, url: 'https://a.example/' }],
				},
				{
					id: 'folder-b',
					title: 'Duplicate',
					dateModified: 0,
					children: [{ id: 'link-b', title: 'B', dateModified: 0, url: 'https://b.example/' }],
				},
			],
		};
		const root = buildBookmarkFolderTree(hub, { all: 'All links', untitled: 'Untitled folder' });
		expect(root.folders.map((folder) => folder.key)).toEqual(['folder-a', 'folder-b']);
		expect(root.folders.map((folder) => folder.name)).toEqual(['Duplicate', 'Duplicate']);
		expect(root.allLinks.map((link) => link.title)).toEqual(['A', 'B']);
	});

	it('normalizes cached payloads and disambiguates duplicate folder ids', () => {
		const normalized = normalizeBookmarkHub({
			version: '1',
			nodes: [
				{ id: 'same', title: 'First', dateModified: 1, children: [] },
				{ id: 'same', title: 'Second', dateModified: 2, children: [] },
			],
		});
		expect(normalized).not.toBeNull();
		if (!normalized) throw new Error('Expected a valid bookmark hub');
		const root = buildBookmarkFolderTree(normalized, { all: 'All links', untitled: 'Untitled folder' });
		expect(root.folders.map((folder) => folder.key)).toEqual(['same', 'same#2']);
		expect(
			normalizeBookmarkHub({ version: '1', nodes: [{ id: 'bad', title: 'Bad', dateModified: Infinity }] }),
		).toBeNull();
	});

	it('disambiguates adversarial duplicate ids without quadratic suffix scans', () => {
		const nodes = Array.from({ length: 5_000 }, (_, index) => ({
			id: index === 2 ? 'same#2' : 'same',
			title: `Folder ${index}`,
			dateModified: index,
			children: [],
		}));
		const root = buildBookmarkFolderTree(
			{ version: '1', uniqueId: 'duplicates', nodes },
			{ all: 'All links', untitled: 'Untitled folder' },
		);
		const keys = root.folders.map((folder) => folder.key);
		expect(new Set(keys).size).toBe(nodes.length);
		expect(keys.slice(0, 4)).toEqual(['same', 'same#2', 'same#2#2', 'same#3']);
	});
});
