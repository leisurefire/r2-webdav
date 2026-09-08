/** @vitest-environment jsdom */
import type { FileEntry } from '@r2-webdav/shared-types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	fileSortValues,
	fileViewPreferences,
	fileViewToolsMarkup,
	saveFileViewPreferences,
	sortedFileEntries,
} from './fileView';

const file = (name: string, size: number, day: number, type: 'file' | 'directory' = 'file'): FileEntry => ({
	name,
	path: name,
	type,
	size,
	modifiedAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
	etag: name,
});
const entries = [file('10.txt', 10, 2), file('2.txt', 20, 1), file('Folder', 0, 3, 'directory')];
beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it.each([
	['name-asc', ['Folder', '2.txt', '10.txt']],
	['name-desc', ['Folder', '10.txt', '2.txt']],
	['modified-desc', ['Folder', '10.txt', '2.txt']],
	['modified-asc', ['Folder', '2.txt', '10.txt']],
	['size-desc', ['Folder', '2.txt', '10.txt']],
	['size-asc', ['Folder', '10.txt', '2.txt']],
] as const)('sorts %s with folders first without mutating the cached listing', (sort, expected) => {
	expect(sortedFileEntries(entries, sort).map((entry) => entry.name)).toEqual(expected);
	expect(entries[0].name).toBe('10.txt');
});

it('uses natural names to order tied sizes and timestamps', () => {
	const tied = [file('10.txt', 10, 1), file('2.txt', 10, 1)];
	expect(sortedFileEntries(tied, 'size-desc').map((entry) => entry.name)).toEqual(['2.txt', '10.txt']);
	expect(sortedFileEntries(tied, 'modified-desc').map((entry) => entry.name)).toEqual(['2.txt', '10.txt']);
});

it('remembers valid preferences and ignores invalid stored values', () => {
	expect(fileViewPreferences()).toEqual({ view: 'grid', sort: 'name-asc' });
	saveFileViewPreferences({ view: 'list', sort: 'size-desc' });
	expect(fileViewPreferences()).toEqual({ view: 'list', sort: 'size-desc' });
	localStorage.setItem('r2_file_view', 'broken');
	localStorage.setItem('r2_file_sort', 'broken');
	expect(fileViewPreferences()).toEqual({ view: 'grid', sort: 'name-asc' });
});

it('exposes the selected view and sort order to assistive technology', () => {
	document.body.innerHTML = fileViewToolsMarkup('list', 'modified-desc');
	expect(document.querySelector('[data-file-view="list"]')?.getAttribute('aria-pressed')).toBe('true');
	expect(document.querySelector('[data-file-view="grid"]')?.getAttribute('aria-pressed')).toBe('false');
	expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(fileSortValues.length);
	expect(document.querySelector('[aria-checked="true"]')?.getAttribute('data-file-sort')).toBe('modified-desc');
});
