// @vitest-environment jsdom

import type { Note, NotePage } from '@r2-webdav/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
		expect(dialog?.querySelector('[data-notes-search]')).not.toBeNull();
		expect(document.querySelector('.notes-search-dropdown')).toBeNull();
	});
});
