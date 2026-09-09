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

it('searches beyond the visible file page and keeps filtering through sorting, paging, and view changes', () => {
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
});

it('preserves Chinese input composition and binds actions on filtered results', async () => {
	history.replaceState({}, '', '/files');
	paintFiles({ ...listing, entries: [{ ...listing.entries[0], name: '中文报告.txt', path: '中文报告.txt' }] });
	const input = search('中文');
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
	expect(input.value).toBe('中文');
	expect(document.activeElement).toBe(input);
	const download = vi.spyOn(api, 'download').mockResolvedValue(undefined);
	document.querySelector<HTMLButtonElement>('[data-download]')!.click();
	expect(download).toHaveBeenCalledExactlyOnceWith('中文报告.txt');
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
