/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import type { Note, NotePage } from '@r2-webdav/shared-types';
import { paintFiles } from './files';
import { notesFolderSidebarMarkup } from '../notes/sidebar';
import { noteExpandedFolders, noteSidebarPages, resetNotesStore, setNoteFolders } from '../notes/store';

afterEach(() => {
	document.body.replaceChildren();
	resetNotesStore();
	vi.restoreAllMocks();
});

// Several full 100-row renders can exceed the default 5 seconds on shared CI CPUs.
it('bounds file DOM, reaches every entry, and sorts the whole listing before paging', { timeout: 15_000 }, () => {
	history.replaceState({}, '', '/files');
	document.body.innerHTML = '<div id="page-content"></div>';
	const listing = {
		path: '',
		entries: Array.from({ length: 205 }, (_, index) => ({
			name: `File ${index}`,
			path: `File ${index}`,
			type: 'file' as const,
			size: index,
			modifiedAt: '2026-01-01T00:00:00Z',
			etag: String(index),
		})),
	};
	paintFiles(listing);
	const seen = new Set<string>();
	for (let page = 0; page < 3; page += 1) {
		const entries = [...document.querySelectorAll<HTMLElement>('[data-open]')];
		expect(entries.length).toBeLessThanOrEqual(100);
		entries.forEach((entry) => seen.add(entry.dataset.open!));
		if (page < 2) {
			document.querySelector<HTMLButtonElement>(`[data-page-index="${page + 1}"]`)!.click();
			expect(document.activeElement?.hasAttribute('data-page-key')).toBe(true);
		}
	}
	expect(seen.size).toBe(205);
	document.querySelector<HTMLButtonElement>('[data-file-sort="size-desc"]')!.click();
	expect(document.querySelector<HTMLElement>('[data-open]')?.dataset.open).toBe('File 204');
	expect(document.querySelectorAll('[data-open]')).toHaveLength(100);
	paintFiles({ path: '', entries: listing.entries.slice(0, 1) });
	expect(document.querySelectorAll('[data-open]')).toHaveLength(1);
	expect(document.querySelector('.list-pagination')).toBeNull();
});

it('pages notes without hiding the selected note and omits collapsed folder descendants', () => {
	const items: Note[] = Array.from({ length: 205 }, (_, index) => ({
		id: `note-${index}`,
		title: `Note ${index}`,
		content: '',
		folderId: null,
		archived: false,
		pinned: false,
		createdAt: '',
		updatedAt: '',
		accessedAt: '',
	}));
	const data: NotePage = { items, page: 1, pageSize: 205, total: 205, hasMore: false };
	document.body.innerHTML = notesFolderSidebarMarkup(data);
	expect(document.querySelectorAll('[data-note]')).toHaveLength(100);
	document.body.innerHTML = notesFolderSidebarMarkup(data, items[204]);
	expect(document.querySelector('[data-note="note-204"]')).not.toBeNull();
	expect(document.querySelectorAll('[data-note]')).toHaveLength(5);
	noteSidebarPages.set('root', 0);
	document.body.innerHTML = notesFolderSidebarMarkup(data, items[204]);
	expect(document.querySelector('[data-note="note-0"]')).not.toBeNull();
	resetNotesStore();
	document.body.innerHTML = notesFolderSidebarMarkup(data, items[204]);
	expect(document.querySelector('[data-note="note-204"]')).not.toBeNull();
	setNoteFolders([{ id: 'folder', name: 'Folder', parentId: null, noteCount: 205, createdAt: '', updatedAt: '' }]);
	items.forEach((note) => (note.folderId = 'folder'));
	document.body.innerHTML = notesFolderSidebarMarkup(data);
	expect(document.querySelectorAll('[data-note]')).toHaveLength(0);
	noteExpandedFolders.add('folder');
	document.body.innerHTML = notesFolderSidebarMarkup(data);
	expect(document.querySelectorAll('[data-note]')).toHaveLength(100);
});
