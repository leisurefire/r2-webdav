import {
	NOTE_SEARCH_PAGE_SIZE,
	NOTE_SEARCH_QUERY_LIMIT,
	type NotePage,
	type NoteSearchPage,
	type NoteSearchResult,
} from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { t } from '../i18n';
import { formatNumber } from '../i18n/format';
import { notesText } from '../i18n/notes';
import { registerSessionDataReset } from '../sessionLifecycle';
import { paintIcons } from '../ui/icons';
import { onDisconnect } from '../ui/lifecycle';
import {
	buttonMarkup,
	controlButtonMarkup,
	html,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
	spinnerMarkup,
} from '../ui/markup';
import { listPage, paginationMarkup } from '../ui/pagination';
import { noteFolderMap, noteFolderPath } from './folderTree';
import { searchNotePage, validNoteSearchQuery } from './search';
import { archivedNotesData, noteFolders, notesData, notesSessionVersion } from './store';

export let noteSearchQuery = '';
registerSessionDataReset(() => {
	noteSearchQuery = '';
});

export function syncNoteSearchTriggers(): void {
	const active = Boolean(noteSearchQuery.trim());
	document.querySelectorAll<HTMLButtonElement>('[data-notes-search-toggle]').forEach((trigger) => {
		trigger.classList.toggle('selected', active);
		trigger.dataset.searchActive = String(active);
	});
}

function highlighted(value: string, query: string): string {
	const index = value.toLowerCase().indexOf(query.toLowerCase());
	if (index < 0) return html(value);
	const end = index + query.length;
	return `${html(value.slice(0, index))}<mark>${html(value.slice(index, end))}</mark>${html(value.slice(end))}`;
}

function rowMarkup(note: NoteSearchResult, query: string, folders: ReturnType<typeof noteFolderMap>): string {
	const folder = noteFolderPath(folders, note.folderId)
		.map((item) => item.name)
		.join(' / ');
	const location = note.archived ? t('archived') : folder || notesText('root');
	const excerpt = note.excerpt.trim();
	return controlButtonMarkup({
		content: `<span class="notes-search-result-icon">${iconMarkup(note.archived ? 'archive' : note.pinned ? 'pin' : 'file-text')}</span><span class="notes-search-result-copy"><strong>${highlighted(note.title || notesText('untitled'), query)}</strong><small>${html(location)}</small>${excerpt ? `<span>${highlighted(excerpt, query)}</span>` : ''}</span>`,
		className: 'notes-search-result',
		attributes: { 'data-notes-search-result': note.id },
	});
}

export function noteSearchSurfaceMarkup(): string {
	const label = notesText('search');
	return `<section class="notes-search-surface" aria-label="${html(label)}">
		<header class="notes-search-surface-head"><strong>${html(label)}</strong>${iconButtonMarkup({ icon: 'x', label: notesText('close'), attributes: { 'data-notes-search-close': true } })}</header>
		<div class="notes-search-input-row"><label class="notes-search-field"><span class="visually-hidden">${html(label)}</span>${iconMarkup('search')}${inputMarkup({ type: 'search', className: 'input', value: noteSearchQuery, attributes: { 'data-notes-search': true, placeholder: notesText('searchPlaceholder'), autocomplete: 'off', maxlength: NOTE_SEARCH_QUERY_LIMIT, spellcheck: 'false' } })}</label>${iconButtonMarkup({ icon: 'x-circle', label: notesText('clear'), className: 'row-action notes-search-clear', attributes: { 'data-notes-search-clear': true, hidden: !noteSearchQuery } })}</div>
		<div class="notes-search-meta"><span class="notes-search-result-status" role="status"></span>${controlButtonMarkup({ content: html(notesText('searchAll')), className: 'notes-search-scope', attributes: { 'data-notes-search-all': true, hidden: true } })}</div>
		<div class="notes-search-results" tabindex="-1" data-notes-search-results></div><div class="notes-search-pages"></div>
	</section>`;
}

export function bindNoteSearchSurface(
	surface: HTMLElement,
	data: NotePage,
	close: (restoreFocus?: boolean) => void,
	selectNote: (id: string) => void,
): void {
	const input = surface.querySelector<HTMLInputElement>('[data-notes-search]')!;
	const clear = surface.querySelector<HTMLButtonElement>('[data-notes-search-clear]')!;
	const scope = surface.querySelector<HTMLButtonElement>('[data-notes-search-all]')!;
	const results = surface.querySelector<HTMLElement>('[data-notes-search-results]')!;
	const status = surface.querySelector<HTMLElement>('.notes-search-result-status')!;
	const pages = surface.querySelector<HTMLElement>('.notes-search-pages')!;
	const session = notesSessionVersion;
	let searchTimer = 0;
	let pending: AbortController | undefined;
	let composing = false;
	let all = false;
	const stop = () => {
		window.clearTimeout(searchTimer);
		searchTimer = 0;
		pending?.abort();
		pending = undefined;
	};
	const empty = (message: string, icon: string, action = '') => {
		results.innerHTML = `<div class="notes-search-empty">${iconMarkup(icon)}<span>${html(message)}</span>${action}</div>`;
		pages.replaceChildren();
		paintIcons(results);
	};
	const show = (page: NoteSearchPage, query: string, focusFirst = false) => {
		const count = notesText(page.total === 1 ? 'matchesOne' : 'matches', { count: formatNumber(page.total) });
		status.textContent = `${notesText(all ? 'everywhere' : 'onDevice')} · ${count}`;
		if (!page.items.length) {
			empty(notesText('noMatches'), 'file-question');
			if (focusFirst) input.focus();
			return;
		}
		const folders = noteFolderMap(noteFolders);
		results.innerHTML = `<div class="notes-search-result-list">${page.items.map((note) => rowMarkup(note, query, folders)).join('')}</div>`;
		results.scrollTop = 0;
		pages.innerHTML = paginationMarkup('note-search', listPage(page.total, page.page - 1, page.pageSize));
		paintIcons(results);
		if (focusFirst)
			results.querySelector<HTMLButtonElement>('[data-notes-search-result]')?.focus({ preventScroll: true });
	};

	const prepare = (everywhere: boolean) => {
		stop();
		all = everywhere;
		noteSearchQuery = input.value;
		syncNoteSearchTriggers();
		clear.hidden = !input.value;
		scope.hidden = !validNoteSearchQuery(input.value);
		scope.textContent = notesText(all ? 'showLocal' : 'searchAll');
		return input.value.trim();
	};
	const local = (page = 1, focusFirst = false) => {
		const query = prepare(false);
		if (!query) {
			status.textContent = '';
			empty(notesText('searchScope'), 'search');
			return;
		}
		const active = notesData?.items ?? data.items;
		const archived = archivedNotesData?.items;
		const notes = archived?.length
			? [...new Map([...active, ...archived].map((note) => [note.id, note])).values()]
			: active;
		show(searchNotePage(notes, query, page), query, focusFirst);
	};
	const searchAll = async (page = 1, focusFirst = false) => {
		if (!validNoteSearchQuery(input.value)) return;
		const query = prepare(true);
		const request = new AbortController();
		pending = request;
		const current = () =>
			!request.signal.aborted && surface.isConnected && session === notesSessionVersion && query === input.value.trim();
		// Paging and retries remove their buttons. Keep Escape inside the surface during the request.
		if (focusFirst) results.focus({ preventScroll: true });
		status.textContent = notesText('searching');
		results.innerHTML = `<div class="notes-search-empty">${spinnerMarkup}</div>`;
		pages.replaceChildren();
		try {
			let found = await api.searchNotes(query, page, request.signal);
			if (!current()) return;
			if (page > 1 && !found.items.length && found.total) {
				found = await api.searchNotes(query, Math.ceil(found.total / NOTE_SEARCH_PAGE_SIZE), request.signal);
				if (!current()) return;
			}
			show(found, query, document.activeElement === results || document.activeElement === scope);
		} catch {
			if (!current()) return;
			status.textContent = notesText('everywhere');
			empty(
				notesText('searchError'),
				'search',
				buttonMarkup({ label: notesText('retrySearch'), attributes: { 'data-notes-search-retry': true } }),
			);
			if (document.activeElement === results)
				results.querySelector<HTMLButtonElement>('[data-notes-search-retry]')?.focus({ preventScroll: true });
		} finally {
			if (pending === request) pending = undefined;
		}
	};
	const schedule = () => {
		if (composing) return;
		prepare(false);
		if (!input.value.trim()) local();
		else searchTimer = window.setTimeout(() => local(), 150);
	};
	input.addEventListener('compositionstart', () => {
		composing = true;
		stop();
		scope.hidden = true;
	});
	input.addEventListener('compositionend', () => {
		composing = false;
		schedule();
	});
	input.addEventListener('input', schedule);
	clear.addEventListener('click', () => {
		input.value = '';
		local();
		input.focus();
	});
	scope.addEventListener('click', () => {
		if (all) local();
		else void searchAll();
	});
	surface.querySelector('[data-notes-search-close]')?.addEventListener('click', () => close(true));
	surface.addEventListener('click', (event) => {
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button') : null;
		if (!button || composing) return;
		if (searchTimer && button.matches('[data-notes-search-retry], [data-notes-search-result], [data-page-key]')) {
			local();
			return;
		}
		if (button.hasAttribute('data-notes-search-retry')) {
			void searchAll(1, true);
			return;
		}
		if (button.dataset.pageKey === 'note-search') {
			const page = Number(button.dataset.pageIndex) + 1;
			if (all) void searchAll(page, true);
			else local(page, true);
			return;
		}
		if (button.dataset.notesSearchResult) {
			close(false);
			selectNote(button.dataset.notesSearchResult);
		}
	});
	surface.addEventListener('keydown', (event) => {
		if (composing || event.isComposing) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			close(true);
			return;
		}
		if (event.target === input && (event.key === 'Enter' || event.key === 'ArrowDown')) {
			if (searchTimer) local();
			event.preventDefault();
			if (pending) return;
			const first = results.querySelector<HTMLButtonElement>('[data-notes-search-result]');
			if (event.key === 'ArrowDown') first?.focus();
			else if (first) first.click();
			else if (!all) void searchAll();
		} else if (
			event.target instanceof HTMLButtonElement &&
			event.target.matches('[data-notes-search-result]') &&
			['ArrowDown', 'ArrowUp'].includes(event.key)
		) {
			event.preventDefault();
			const entries = [...results.querySelectorAll<HTMLButtonElement>('[data-notes-search-result]')];
			const index = entries.indexOf(event.target);
			if (event.key === 'ArrowUp' && index === 0) input.focus();
			else entries[(index + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length]?.focus();
		}
	});
	local();
	// Both hosts are mounted here. Route immediate typing and Escape to the search surface.
	input.focus({ preventScroll: true });
	onDisconnect(surface, stop);
}
