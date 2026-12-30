/** @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { setBookmarkHub } from '../bookmarks/store';
import { setLocale } from '../i18n';
import { installSessionEndHandling } from '../sessionLifecycle';
import { paintBookmarkView } from './bookmarks';
import { cacheFiles, openFileDirectory, paintFiles } from './files';

function resetSession(): void {
	const stop = installSessionEndHandling({
		listen(listener) {
			listener.started?.();
			return () => {};
		},
		prepare() {},
		clear: async () => {},
		redirect() {},
	});
	stop();
}

beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	resetSession();
	setLocale('en');
	document.body.innerHTML = '<div id="page-content"></div>';
});

afterEach(() => {
	resetSession();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const listing = {
	path: '',
	entries: Array.from({ length: 205 }, (_, index) => ({
		name: `Report ${index}.txt`,
		path: `Report ${index}.txt`,
		type: 'file' as const,
		size: index,
		modifiedAt: '2026-01-01T00:00:00Z',
		etag: String(index),
	})),
};

function search(value: string): HTMLInputElement {
	const input = document.querySelector<HTMLInputElement>('.collection-search input')!;
	input.focus();
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	return input;
}

// Exercise every large-list transition with enough time for shared CI CPUs.
it(
	'searches beyond the visible file page and keeps filtering through sorting, paging, and view changes',
	{ timeout: 15_000 },
	() => {
		history.replaceState({}, '', '/files');
		paintFiles(listing, { view: 'grid', sort: 'name-asc' });
		document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!.click();
		const input = search('  REPORT 204  ');
		expect(document.querySelectorAll('[data-open]')).toHaveLength(1);
		expect(document.querySelector('[data-open]')?.getAttribute('data-open')).toBe('Report 204.txt');
		expect(document.querySelector('.list-pagination')).toBeNull();
		expect(document.activeElement).toBe(input);
		expect(document.querySelector('[data-files-search]')).toBe(input);
		search('report 1');
		expect(document.querySelectorAll('[data-open]')).toHaveLength(100);
		expect(document.querySelector('.list-pagination')?.textContent).toContain('100 / 111');
		document.querySelector<HTMLButtonElement>('[data-file-sort="size-desc"]')!.click();
		expect(document.querySelector('[data-open]')?.getAttribute('data-open')).toBe('Report 199.txt');
		document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!.click();
		expect(document.querySelectorAll('[data-open]')).toHaveLength(11);
		document.querySelector<HTMLButtonElement>('[data-file-view="list"]')!.click();
		expect(document.querySelector('.file-browser-body')?.getAttribute('data-file-view-mode')).toBe('list');
		expect(document.querySelectorAll('[data-open]')).toHaveLength(11);
		search('no match');
		expect(document.querySelector('.file-empty')?.textContent).toContain('No matching files');
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		expect(input.value).toBe('');
		expect(document.activeElement).toBe(input);
		expect(document.querySelectorAll('[data-open]')).toHaveLength(100);
		expect(document.querySelector('.list-pagination')?.textContent).toContain('100 / 205');
	},
);

it('creates actions for the requested file on the first keyboard or pointer open, including after paging', () => {
	history.replaceState({}, '', '/files');
	paintFiles(listing);
	expect(document.querySelectorAll('.file-card [role="menuitem"]')).toHaveLength(0);
	document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!.click();
	const card = document.querySelectorAll<HTMLElement>('.file-card')[2];
	const toggle = card.querySelector<HTMLButtonElement>('[data-menu-toggle]')!;
	const path = card.querySelector<HTMLElement>('[data-open]')!.dataset.open;
	toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
	const last = card.querySelector<HTMLElement>('[data-delete]')!;
	expect(last.dataset.delete).toBe(path);
	expect(document.activeElement).toBe(last);
	expect(document.querySelectorAll('.file-card [role="menuitem"]')).toHaveLength(4);
	expect(last.querySelector('svg')).toBeTruthy();
	last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
	expect(document.activeElement).toBe(toggle);
	toggle.click();
	expect(card.querySelector('[data-delete]')).toBe(last);
	expect(card.querySelector<HTMLElement>('[data-file-move]')?.dataset.fileMove).toBe(path);
});

it('preserves Chinese input composition and binds actions on filtered results', async () => {
	history.replaceState({}, '', '/files');
	paintFiles({ ...listing, entries: [{ ...listing.entries[0], name: '中文报告.txt', path: '中文报告.txt' }] });
	const input = search('中文');
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
	expect(input.value).toBe('中文');
	expect(document.activeElement).toBe(input);
	const download = vi.spyOn(api, 'download').mockResolvedValue(undefined);
	document.querySelector<HTMLButtonElement>('.file-card [data-menu-toggle]')!.click();
	document.querySelector<HTMLButtonElement>('[data-download]')!.click();
	expect(download).toHaveBeenCalledExactlyOnceWith('中文报告.txt');
});

it.each(['files', 'links'])('preserves selection and scroll during a background %s refresh', (scope) => {
	history.replaceState({}, '', `/${scope}`);
	document.body.insertAdjacentHTML('afterbegin', '<aside id="sidebar-context"></aside>');
	const paint =
		scope === 'files' ? () => paintFiles({ ...listing, entries: listing.entries.slice(0, 4) }) : paintBookmarkView;
	paint();
	const previous = search('Report');
	previous.setSelectionRange(1, 4, 'backward');
	document.querySelector('.file-browser-body')!.scrollTop = 120;
	document.querySelector('.notes-tree')!.scrollTop = 30;
	paint();
	const input = document.querySelector<HTMLInputElement>('.collection-search input')!;
	expect(input).not.toBe(previous);
	expect(document.activeElement).toBe(input);
	expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([1, 4, 'backward']);
	expect(document.querySelector('.file-browser-body')!.scrollTop).toBe(120);
	expect(document.querySelector('.notes-tree')!.scrollTop).toBe(30);
	const external = document.createElement('button');
	document.body.append(external);
	external.focus();
	paint();
	expect(document.activeElement).toBe(external);
});

it('waits for composition to finish before applying the latest refreshed listing', () => {
	history.replaceState({}, '', '/files');
	const paint = (name: string) => paintFiles({ path: '', entries: [{ ...listing.entries[0], name, path: name }] });
	paint('Old.txt');
	const input = search('');
	input.dispatchEvent(new CompositionEvent('compositionstart'));
	input.value = 'baogao';
	input.dispatchEvent(new InputEvent('input', { isComposing: true }));
	paint('报告 1.txt');
	paint('报告 2.txt');
	expect(document.querySelector('[data-files-search]')).toBe(input);
	expect(document.querySelector('[data-open]')?.getAttribute('data-open')).toBe('Old.txt');
	input.value = '报告';
	input.dispatchEvent(new CompositionEvent('compositionend'));
	expect(document.querySelector<HTMLInputElement>('[data-files-search]')?.value).toBe('报告');
	expect(document.activeElement).toBe(document.querySelector('[data-files-search]'));
	expect(document.querySelector('[data-open]')?.getAttribute('data-open')).toBe('报告 2.txt');
});

it('clears the file query on folder navigation and session reset', () => {
	history.replaceState({}, '', '/files');
	document.body.insertAdjacentHTML('afterbegin', '<button class="nav-button active" data-route="/files"></button>');
	paintFiles(listing);
	search('report');
	cacheFiles({ path: 'Folder', entries: [{ ...listing.entries[0], name: 'Other.txt', path: 'Folder/Other.txt' }] });
	openFileDirectory('Folder');
	expect(document.querySelector<HTMLInputElement>('[data-files-search]')?.value).toBe('');
	expect(document.querySelector('[data-open]')?.getAttribute('data-open')).toBe('Folder/Other.txt');
	search('private query');
	resetSession();
	paintFiles(listing);
	expect(document.querySelector<HTMLInputElement>('[data-files-search]')?.value).toBe('');
});

it('searches bookmark titles, URLs and folder paths, reports no results, and clears with Escape', () => {
	history.replaceState({}, '', '/links');
	setBookmarkHub({
		version: '1',
		uniqueId: 'search',
		nodes: [
			{
				id: 'folder',
				title: '参考资料',
				dateModified: 0,
				children: [{ id: 'first', title: 'Example Guide', url: 'https://example.com/docs', dateModified: 0 }],
			},
			{ id: 'second', title: 'Another Link', url: 'https://other.example.net', dateModified: 0 },
		],
	});
	paintBookmarkView();
	const visible = () =>
		[...document.querySelectorAll<HTMLAnchorElement>('.bookmark-card')].filter((card) => !card.hidden);
	for (const query of ['  GUIDE  ', 'example.com/docs', '参考资料']) {
		const input = search(query);
		expect(visible().map((card) => card.href)).toEqual(['https://example.com/docs']);
		expect(document.activeElement).toBe(input);
	}
	const input = search('no match');
	expect(visible()).toHaveLength(0);
	expect(document.querySelector<HTMLElement>('[data-bookmark-search-empty]')?.hidden).toBe(false);
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
	expect(input.value).toBe('');
	expect(visible()).toHaveLength(2);
	expect(document.querySelector<HTMLElement>('[data-bookmark-search-empty]')?.hidden).toBe(true);
});

it('keeps bookmark filtering, focus and folder selection when switching views and remembers the preference', () => {
	history.replaceState({}, '', '/links');
	localStorage.setItem('r2_file_view', 'grid');
	setBookmarkHub({
		version: '1',
		uniqueId: 'views',
		nodes: [
			{
				id: 'folder',
				title: 'Reference',
				dateModified: 0,
				children: [
					{ id: 'guide', title: 'Guide', url: 'https://example.com/guide', dateModified: 1 },
					{ id: 'other', title: 'Other', url: 'https://example.com/other', dateModified: 0 },
				],
			},
		],
	});
	paintBookmarkView();
	const folder = document.querySelector<HTMLSelectElement>('.bookmark-folder-select')!;
	folder.value = 'folder';
	folder.dispatchEvent(new Event('change', { bubbles: true }));
	const input = search('guide');
	const list = document.querySelector<HTMLButtonElement>('[data-bookmark-view="list"]')!;
	list.focus();
	list.click();
	expect(document.activeElement).toBe(list);
	expect(document.querySelector('[data-bookmark-view-mode]')?.getAttribute('data-bookmark-view-mode')).toBe('list');
	expect(list.getAttribute('aria-pressed')).toBe('true');
	expect(document.querySelector('[data-bookmark-view="grid"]')?.getAttribute('aria-pressed')).toBe('false');
	expect(document.querySelector('[data-links-search]')).toBe(input);
	expect(
		[...document.querySelectorAll<HTMLAnchorElement>('.bookmark-card')]
			.filter((card) => !card.hidden)
			.map((card) => card.href),
	).toEqual(['https://example.com/guide']);
	expect(localStorage.getItem('r2_bookmark_view')).toBe('list');
	expect(localStorage.getItem('r2_file_view')).toBe('grid');
	paintBookmarkView();
	expect(document.querySelector<HTMLSelectElement>('.bookmark-folder-select')?.value).toBe('folder');
	expect(document.querySelector<HTMLInputElement>('[data-links-search]')?.value).toBe('guide');
	expect(document.querySelector('[data-bookmark-view-mode]')?.getAttribute('data-bookmark-view-mode')).toBe('list');
	resetSession();
	paintBookmarkView();
	expect(document.querySelector('[data-bookmark-view-mode]')?.getAttribute('data-bookmark-view-mode')).toBe('list');
	document.querySelector<HTMLButtonElement>('[data-bookmark-view="grid"]')!.click();
	expect(localStorage.getItem('r2_bookmark_view')).toBe('grid');
});

it('keeps bookmark empty states visible in either view', () => {
	history.replaceState({}, '', '/links');
	setBookmarkHub({ version: '1', uniqueId: 'empty', nodes: [] });
	paintBookmarkView();
	for (const view of ['list', 'grid']) {
		document.querySelector<HTMLButtonElement>('[data-bookmark-view="' + view + '"]')!.click();
		expect(document.querySelector('.bookmarks-grid')?.classList.contains('empty')).toBe(true);
		expect(document.querySelector<HTMLElement>('[data-bookmark-search-empty]')?.hidden).toBe(false);
	}
});

it('keeps unchanged results mounted, waits for composition and restores the full list after clearing', () => {
	history.replaceState({}, '', '/files');
	paintFiles({ ...listing, entries: listing.entries.slice(0, 3) });
	const original = document.querySelector('[data-open]');
	const input = search('r');
	expect(document.querySelector('[data-open]')).toBe(original);
	input.value = '中文';
	input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
	expect(document.querySelector('[data-open]')).toBe(original);
	input.dispatchEvent(new CompositionEvent('compositionend'));
	expect(document.querySelector('.collection-count')?.textContent).toBe('0 results');
	document.querySelector<HTMLButtonElement>('[data-clear-search]')!.click();
	expect(document.activeElement).toBe(input);
	expect(input.value).toBe('');
	expect(document.querySelectorAll('[data-open]')).toHaveLength(3);
	expect(document.querySelector('.collection-count')?.textContent).toBe('3 items');
});

it('pages all nested bookmarks, keeps the focused search, and sorts across pages', () => {
	history.replaceState({}, '', '/links');
	setBookmarkHub({
		version: '1',
		uniqueId: 'paged',
		nodes: [
			{
				id: 'parent',
				title: 'Reading',
				dateModified: 0,
				children: [
					{
						id: 'child',
						title: 'Journal',
						dateModified: 0,
						children: Array.from({ length: 205 }, (_, i) => ({
							id: String(i),
							title: `Report ${i}`,
							url: `https://example.com/${i}`,
							dateModified: i,
						})),
					},
				],
			},
		],
	});
	paintBookmarkView();
	const cards = () => [...document.querySelectorAll('.bookmark-card strong')].map((n) => n.textContent);
	expect(cards()).toHaveLength(100);
	document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!.click();
	expect(cards()[0]).toBe('Report 100');
	expect(document.activeElement?.hasAttribute('data-page-key')).toBe(true);
	const input = search('report 204');
	expect(cards()).toEqual(['Report 204']);
	expect(document.activeElement).toBe(input);
	expect(document.querySelector('.list-pagination')).toBeNull();
	search('journal');
	const descending = document.querySelector<HTMLButtonElement>('[data-bookmark-sort="name-desc"]')!;
	descending.click();
	expect(cards()[0]).toBe('Report 204');
	expect(descending.getAttribute('aria-checked')).toBe('true');
	expect(document.activeElement).toBe(document.querySelector('.bookmark-sort-menu [data-menu-toggle]'));
	expect(localStorage.getItem('r2_bookmark_sort')).toBe('name-desc');
	document.querySelector<HTMLButtonElement>('[data-bookmark-sort="modified-asc"]')!.click();
	expect(cards()[0]).toBe('Report 1');
	document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!.click();
	document.querySelector<HTMLButtonElement>('[data-bookmark-view="list"]')!.click();
	expect(cards()[0]).toBe('Report 101');
	document.querySelector<HTMLButtonElement>('[data-page-index="2"]')!.click();
	expect(cards()).toEqual(['Report 201', 'Report 202', 'Report 203', 'Report 204', 'Report 0']);
	const folder = document.querySelector<HTMLSelectElement>('.bookmark-folder-select')!;
	folder.value = 'parent';
	folder.dispatchEvent(new Event('change', { bubbles: true }));
	expect(cards()).toHaveLength(100);
	expect(document.querySelector('.collection-count')?.textContent).toBe('205 results');
	document.querySelector<HTMLButtonElement>('[data-bookmark-sort="original"]')!.click();
	expect(cards()[0]).toBe('Report 0');
});
