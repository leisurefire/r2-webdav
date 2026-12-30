// @vitest-environment jsdom

import type { Note, NotePage, NoteSearchPage } from '@r2-webdav/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { searchNotePage } from './search';
import { setLocale } from '../i18n';
import { bindNoteSidebar, notesFolderSidebarMarkup } from './sidebar';

const notes: Note[] = [
	{
		id: '11111111-1111-4111-8111-111111111111',
		title: 'Alpha plan',
		content: 'Milestone details',
		pinned: false,
		archived: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		accessedAt: '2026-01-01T00:00:00.000Z',
		folderId: null,
	},
	{
		id: '22222222-2222-4222-8222-222222222222',
		title: 'Beta list',
		content: 'Shopping list',
		pinned: false,
		archived: false,
		createdAt: '2026-01-02T00:00:00.000Z',
		updatedAt: '2026-01-02T00:00:00.000Z',
		accessedAt: '2026-01-02T00:00:00.000Z',
		folderId: null,
	},
];

const data: NotePage = { items: notes, page: 1, pageSize: 50, total: notes.length, hasMore: false };

function installViewport(mobile: boolean): void {
	vi.stubGlobal('matchMedia', () => ({
		matches: mobile,
		media: '',
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	}));
}

function renderSidebar(): HTMLButtonElement {
	document.body.innerHTML = notesFolderSidebarMarkup(data);
	const sidebar = document.querySelector<HTMLElement>('.notes-folders')!;
	bindNoteSidebar(sidebar, data);
	return sidebar.querySelector<HTMLButtonElement>('[data-notes-search-toggle]')!;
}

describe('adaptive note search', () => {
	afterEach(() => {
		document.querySelector<HTMLElement>('[data-notes-search-clear]')?.click();
		document.querySelector<HTMLElement>('[data-notes-search-close]')?.click();
		document.body.replaceChildren();
		setLocale('en');
		vi.unstubAllGlobals();
		vi.useRealTimers();
		vi.restoreAllMocks();
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
	});

	it.each([
		['en', 'Notes', 'Note folders'],
		['zh', '便签', '便签目录'],
	] as const)('keeps the %s sidebar heading short and the folder label descriptive', (locale, heading, description) => {
		setLocale(locale);
		document.body.innerHTML = notesFolderSidebarMarkup(data);
		expect(document.querySelector('.sidebar-context-title')?.textContent).toBe(heading);
		expect(document.querySelector('.notes-folders')?.getAttribute('aria-label')).toBe(description);
		expect(document.querySelector('[data-notes-search-toggle]')).not.toBeNull();
	});

	it('focuses desktop search on open so Escape works before the next animation frame', () => {
		vi.useFakeTimers();
		installViewport(false);
		const trigger = renderSidebar();
		trigger.focus();
		trigger.click();
		expect(document.activeElement).toBe(document.querySelector('[data-notes-search]'));
		document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		expect(document.querySelector('.notes-search-dropdown')).toBeNull();
		expect(trigger.getAttribute('aria-expanded')).toBe('false');
		expect(document.activeElement).toBe(trigger);
	});

	it('opens an anchored dropdown and filters results on desktop', () => {
		vi.useFakeTimers();
		installViewport(false);
		const trigger = renderSidebar();

		trigger.click();

		const dropdown = document.querySelector<HTMLElement>('.notes-search-dropdown');
		expect(dropdown).not.toBeNull();
		expect(document.querySelector('.notes-search-dialog')).toBeNull();
		const input = dropdown!.querySelector<HTMLInputElement>('[data-notes-search]')!;
		input.value = 'alpha';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(dropdown!.querySelectorAll('[data-notes-search-result]')).toHaveLength(0);
		vi.advanceTimersByTime(150);
		expect(dropdown!.querySelectorAll('[data-notes-search-result]')).toHaveLength(1);
		expect(dropdown!.textContent).toContain('Alpha plan');
		expect(dropdown!.textContent).not.toContain('Beta list');
	});

	it('flushes the latest query before Enter and cancels work when search is removed', async () => {
		vi.useFakeTimers();
		installViewport(false);
		const trigger = renderSidebar();
		trigger.click();
		const input = document.querySelector<HTMLInputElement>('[data-notes-search]')!;
		input.value = 'beta';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
		expect(document.activeElement?.textContent).toContain('Beta list');
		input.value = 'alpha';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector<HTMLElement>('[data-notes-search-close]')!.click();
		await Promise.resolve();
		vi.advanceTimersByTime(200);
		expect(document.querySelector('[data-notes-search-result]')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('keeps the IME candidate private until composition finishes and ignores a late response', async () => {
		vi.useFakeTimers();
		installViewport(false);
		const search = vi.spyOn(api, 'searchNotes');
		let resolve!: (page: NoteSearchPage) => void;
		const delayed = new Promise<NoteSearchPage>((done) => {
			resolve = done;
		});
		search.mockReturnValueOnce(delayed);
		renderSidebar().click();
		const input = document.querySelector<HTMLInputElement>('[data-notes-search]')!;
		const scope = document.querySelector<HTMLButtonElement>('[data-notes-search-all]')!;
		input.dispatchEvent(new Event('compositionstart'));
		input.value = 'pin';
		input.dispatchEvent(new Event('input'));
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
		vi.advanceTimersByTime(200);
		expect(search).not.toHaveBeenCalled();
		expect(scope.hidden).toBe(true);
		input.value = '计划';
		input.dispatchEvent(new Event('compositionend'));
		scope.click();
		expect(search).toHaveBeenCalledWith('计划', 1, expect.any(AbortSignal));
		input.value = 'beta';
		input.dispatchEvent(new Event('input'));
		expect(search.mock.calls[0][2]?.aborted).toBe(true);
		vi.advanceTimersByTime(150);
		resolve(searchNotePage(notes, 'alpha'));
		await delayed;
		expect(document.querySelector('[data-notes-search-result]')?.textContent).toContain('Beta list');
	});

	it('retries the same query, pages through results and escapes the highlighted preview', async () => {
		vi.useFakeTimers();
		installViewport(false);
		const items = Array.from({ length: 41 }, (_, i) => ({
			...notes[0],
			id: crypto.randomUUID(),
			title: `<b>Plan ${i}</b>`,
			content: '<i>plan</i>',
		}));
		const search = vi
			.spyOn(api, 'searchNotes')
			.mockRejectedValueOnce(new Error('offline'))
			.mockImplementation(async (query, page) => searchNotePage(items, query, page));
		renderSidebar().click();
		const input = document.querySelector<HTMLInputElement>('[data-notes-search]')!;
		input.value = 'plan';
		input.dispatchEvent(new Event('input'));
		document.querySelector<HTMLButtonElement>('[data-notes-search-all]')!.click();
		await vi.advanceTimersByTimeAsync(0);
		document.querySelector<HTMLButtonElement>('[data-notes-search-retry]')!.click();
		await vi.advanceTimersByTimeAsync(0);
		expect(document.querySelectorAll('[data-notes-search-result]')).toHaveLength(40);
		const next = document.querySelector<HTMLButtonElement>('[data-page-index="1"]')!;
		next.focus();
		next.click();
		expect(document.activeElement).toBe(document.querySelector('[data-notes-search-results]'));
		await vi.advanceTimersByTimeAsync(0);
		expect(search).toHaveBeenLastCalledWith('plan', 2, expect.any(AbortSignal));
		expect(document.querySelectorAll('[data-notes-search-result]')).toHaveLength(1);
		const copy = document.querySelector('.notes-search-result-copy')!;
		expect(copy.textContent).toContain('<b>Plan 40</b>');
		expect(copy.querySelector('b,i')).toBeNull();
		expect(copy.querySelectorAll('mark')).toHaveLength(2);
		expect(document.activeElement?.getAttribute('data-notes-search-result')).toBe(items[40].id);
	});

	it('opens a modal popup on mobile', () => {
		installViewport(true);
		Object.defineProperties(HTMLDialogElement.prototype, {
			showModal: {
				configurable: true,
				value(this: HTMLDialogElement) {
					this.setAttribute('open', '');
				},
			},
			close: {
				configurable: true,
				value(this: HTMLDialogElement, returnValue = '') {
					this.returnValue = returnValue;
					this.removeAttribute('open');
					this.dispatchEvent(new Event('close'));
				},
			},
		});
		const trigger = renderSidebar();

		trigger.click();

		const dialog = document.querySelector<HTMLDialogElement>('.notes-search-dialog');
		expect(dialog?.open).toBe(true);
		expect(document.activeElement).toBe(dialog?.querySelector('[data-notes-search]'));
		expect(document.querySelector('.notes-search-dropdown')).toBeNull();
	});
});
