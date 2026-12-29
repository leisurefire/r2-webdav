import type { Note, NotePage } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import {
	closeActionMenus,
	confirmAction,
	errorMessage,
	html,
	loadingMarkup,
	pageFromPath,
	refreshIcons,
	toast,
} from '../shell';
import { locale, t } from '../i18n';
import {
	actionMenuMarkup,
	collapseTreeBranch,
	controlButtonMarkup,
	expandTreeBranch,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
	menuItemMarkup,
	openFolderDialog,
	openTextDialog,
	renderTreeNodes,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { spinnerMarkup } from '../ui/markup';
import { onDisconnect } from '../ui/lifecycle';
import { bindPagination, LIST_PAGE_SIZE, listPage, paginationMarkup } from '../ui/pagination';
import { MOBILE_VIEWPORT_QUERY } from '../ui/viewport';
import { trackNoteNetworkOp } from './commits';
import {
	buildNoteFolderTree,
	canCreateNoteFolder,
	canMoveNoteFolder,
	groupNotesByFolder,
	noteFolderDescendantIds,
	noteFolderPath,
} from './folderTree';
import {
	archivedNotesData,
	archiveExpanded,
	draggingNoteFolderId,
	noteContentLoaded,
	noteExpandedFolders,
	noteSidebarPages,
	noteFolders,
	noteScopesLoaded,
	noteScopesLoading,
	notesData,
	notesSessionVersion,
	notesLoadingMore,
	noteSort,
	noteSortValues,
	type NoteSort,
	selectedNoteFolderId,
	setArchiveExpanded,
	setDraggingNoteFolderId,
	setNoteFolders,
	setNoteFoldersLoaded,
	setNoteSort,
	setNotesData,
	setSelectedNoteFolderId,
} from './store';
import { trySetLocalStorage } from '../utils/storage';
import {
	canRetainAdditionalNote,
	emptyNotePage,
	ensureFolderNotesLoaded,
	ensureNoteContent,
	fetchNoteForNavigation,
	invalidateRetainedNoteBudget,
	knownNoteFolderIds,
	loadArchivedNotes,
	moveNoteFolderOptimistically,
	noteScopeKey,
	loadNoteFolders,
	optimisticallyUpdateNote,
	queueNoteFolderMutation,
	waitForNoteFolderMutation,
} from './scope';
import {
	currentSelectedNoteId,
	deleteNote,
	loadMoreNotes,
	paintNotes,
	renderNotes,
	replaceNotesSidebar,
	setNotesTreeScrollTop,
	syncNoteMetadata,
	syncNotePinControls,
} from './controller';
import { sortNotes } from './sorting';
import type { NoteChanges } from './outbox';
import { cacheNotes, invalidateNoteCaches } from './cache';

let noteSearchQuery = '';
const noteFolderActionsInFlight = new Set<string>();

const NOTE_SEARCH_RESULT_LIMIT = 40;

interface ActiveNoteSearch {
	trigger: HTMLButtonElement;
	close: (restoreFocus?: boolean) => void;
}

let activeNoteSearch: ActiveNoteSearch | null = null;
let pagedSelection: string | undefined;

function searchableNotes(data: NotePage): Note[] {
	const byId = new Map<string, Note>();
	for (const note of notesData?.items ?? data.items) byId.set(note.id, note);
	for (const note of archivedNotesData?.items ?? []) byId.set(note.id, note);
	return [...byId.values()];
}

function matchingNotes(data: NotePage): Note[] {
	const query = noteSearchQuery.trim().toLocaleLowerCase();
	if (!query) return [];
	return searchableNotes(data).filter((note) => `${note.title}\n${note.content}`.toLocaleLowerCase().includes(query));
}

function noteSearchResultsMarkup(data: NotePage): string {
	const query = noteSearchQuery.trim();
	if (!query) {
		return `<div class="notes-search-empty">${iconMarkup('search')}<span>${locale === 'zh' ? '输入关键词搜索便签标题和已加载的正文' : 'Search note titles and loaded content'}</span></div>`;
	}
	const matches = matchingNotes(data);
	if (!matches.length) {
		return `<div class="notes-search-empty">${iconMarkup('file-question')}<span>${locale === 'zh' ? '没有找到匹配的便签' : 'No matching notes'}</span></div>`;
	}
	const visible = matches.slice(0, NOTE_SEARCH_RESULT_LIMIT);
	const resultLabel =
		locale === 'zh'
			? `找到 ${matches.length} 个便签${matches.length > visible.length ? `，显示前 ${visible.length} 个` : ''}`
			: `${matches.length} note${matches.length === 1 ? '' : 's'} found${matches.length > visible.length ? `, showing the first ${visible.length}` : ''}`;
	const rows = visible
		.map((note) => {
			const folderPath = noteFolderPath(noteFolders, note.folderId)
				.map((folder) => folder.name)
				.join(' / ');
			const location = note.archived ? t('archived') : folderPath || (locale === 'zh' ? '根目录' : 'Root');
			const excerpt = note.content.replace(/\s+/g, ' ').trim().slice(0, 96);
			return controlButtonMarkup({
				content: `<span class="notes-search-result-icon">${iconMarkup(note.archived ? 'archive' : note.pinned ? 'pin' : 'file-text')}</span><span class="notes-search-result-copy"><strong>${html(note.title || (locale === 'zh' ? '无标题便签' : 'Untitled note'))}</strong><small>${html(location)}</small>${excerpt ? `<span>${html(excerpt)}</span>` : ''}</span>`,
				className: 'notes-search-result',
				attributes: { 'data-notes-search-result': note.id },
			});
		})
		.join('');
	return `<div class="notes-search-result-status">${html(resultLabel)}</div><div class="notes-search-result-list" role="list">${rows}</div>`;
}

function noteSearchSurfaceMarkup(data: NotePage): string {
	const searchLabel = locale === 'zh' ? '搜索便签' : 'Search notes';
	const clearLabel = locale === 'zh' ? '清除搜索' : 'Clear search';
	const closeLabel = locale === 'zh' ? '关闭搜索' : 'Close search';
	return `<section class="notes-search-surface" aria-label="${searchLabel}">
		<header class="notes-search-surface-head"><strong>${searchLabel}</strong>${iconButtonMarkup({ icon: 'x', label: closeLabel, attributes: { 'data-notes-search-close': true } })}</header>
		<div class="notes-search-input-row"><label class="notes-search-field"><span class="visually-hidden">${searchLabel}</span>${iconMarkup('search')}${inputMarkup({ type: 'search', className: 'input', value: noteSearchQuery, attributes: { 'data-notes-search': true, placeholder: locale === 'zh' ? '搜索便签…' : 'Search notes…', autocomplete: 'off', spellcheck: 'false' } })}</label>${iconButtonMarkup({ icon: 'x-circle', label: clearLabel, className: 'row-action notes-search-clear', attributes: { 'data-notes-search-clear': true, hidden: !noteSearchQuery } })}</div>
		<div class="notes-search-results" data-notes-search-results aria-live="polite">${noteSearchResultsMarkup(data)}</div>
	</section>`;
}

function syncNoteSearchUi(data: NotePage): void {
	document.querySelectorAll<HTMLInputElement>('[data-notes-search]').forEach((input) => {
		if (input.value !== noteSearchQuery) input.value = noteSearchQuery;
	});
	document.querySelectorAll<HTMLButtonElement>('[data-notes-search-toggle]').forEach((trigger) => {
		trigger.classList.toggle('selected', Boolean(noteSearchQuery.trim()));
		trigger.setAttribute('data-search-active', String(Boolean(noteSearchQuery.trim())));
	});
	document.querySelectorAll<HTMLElement>('.notes-search-surface').forEach((surface) => {
		const results = surface.querySelector<HTMLElement>('[data-notes-search-results]');
		if (results) results.innerHTML = noteSearchResultsMarkup(data);
		const clear = surface.querySelector<HTMLButtonElement>('[data-notes-search-clear]');
		if (clear) clear.hidden = !noteSearchQuery;
	});
	refreshIcons();
}

function bindNoteSearchSurface(
	surface: HTMLElement,
	data: NotePage,
	close: (restoreFocus?: boolean) => void,
	selectNote: (noteId: string) => void,
): void {
	const input = surface.querySelector<HTMLInputElement>('[data-notes-search]');
	let searchTimer = 0;
	const flushSearch = () => {
		window.clearTimeout(searchTimer);
		searchTimer = 0;
		if (surface.isConnected) syncNoteSearchUi(data);
	};
	input?.addEventListener('input', () => {
		noteSearchQuery = input.value;
		window.clearTimeout(searchTimer);
		searchTimer = window.setTimeout(flushSearch, 150);
	});
	surface.querySelector('[data-notes-search-clear]')?.addEventListener('click', () => {
		noteSearchQuery = '';
		flushSearch();
		input?.focus();
	});
	surface.querySelector('[data-notes-search-close]')?.addEventListener('click', () => close(true));
	surface.addEventListener('click', (event) => {
		const target =
			event.target instanceof Element ? event.target.closest<HTMLElement>('[data-notes-search-result]') : null;
		const noteId = target?.dataset.notesSearchResult;
		if (!noteId) return;
		close(false);
		selectNote(noteId);
	});
	surface.addEventListener('keydown', (event) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			close(true);
			return;
		}
		if (event.target === input && event.key === 'ArrowDown') {
			if (searchTimer) flushSearch();
			event.preventDefault();
			surface.querySelector<HTMLButtonElement>('[data-notes-search-result]')?.focus();
		} else if (event.target === input && event.key === 'Enter') {
			if (searchTimer) flushSearch();
			const first = surface.querySelector<HTMLButtonElement>('[data-notes-search-result]');
			if (first) {
				event.preventDefault();
				first.click();
			}
		} else if (
			event.target instanceof HTMLButtonElement &&
			event.target.matches('[data-notes-search-result]') &&
			(event.key === 'ArrowDown' || event.key === 'ArrowUp')
		) {
			event.preventDefault();
			const results = [...surface.querySelectorAll<HTMLButtonElement>('[data-notes-search-result]')];
			const index = results.indexOf(event.target);
			if (event.key === 'ArrowUp' && index === 0) input?.focus();
			else results[(index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length]?.focus();
		}
	});
	const focusFrame = requestAnimationFrame(() => {
		if (surface.isConnected) input?.focus({ preventScroll: true });
	});
	onDisconnect(surface, () => {
		window.clearTimeout(searchTimer);
		cancelAnimationFrame(focusFrame);
	});
}

function openDesktopNoteSearch(trigger: HTMLButtonElement, data: NotePage, selectNote: (noteId: string) => void): void {
	const host = document.createElement('div');
	host.className = 'notes-search-dropdown';
	host.setAttribute('role', 'dialog');
	host.setAttribute('aria-label', locale === 'zh' ? '搜索便签' : 'Search notes');
	host.innerHTML = noteSearchSurfaceMarkup(data);
	document.body.append(host);
	trigger.setAttribute('aria-expanded', 'true');
	const surface = host.querySelector<HTMLElement>('.notes-search-surface')!;
	let closed = false;
	let unregisterDisconnect = () => {};
	const place = () => {
		const rect = trigger.getBoundingClientRect();
		const viewport = window.visualViewport;
		const viewportLeft = viewport?.offsetLeft ?? 0;
		const viewportTop = viewport?.offsetTop ?? 0;
		const viewportWidth = viewport?.width ?? window.innerWidth;
		const viewportHeight = viewport?.height ?? window.innerHeight;
		const edge = 8;
		const width = Math.min(360, viewportWidth - edge * 2);
		const left = Math.max(
			viewportLeft + edge,
			Math.min(rect.right - width, viewportLeft + viewportWidth - width - edge),
		);
		const availableBelow = viewportTop + viewportHeight - rect.bottom - edge;
		const availableAbove = rect.top - viewportTop - edge;
		const maxHeight = Math.max(180, Math.min(440, Math.max(availableBelow, availableAbove)));
		host.style.width = `${width}px`;
		host.style.left = `${left}px`;
		host.style.maxHeight = `${maxHeight}px`;
		const renderedHeight = Math.min(host.scrollHeight, maxHeight);
		host.style.top = `${availableBelow >= Math.min(renderedHeight, 240) ? rect.bottom + 6 : Math.max(viewportTop + edge, rect.top - renderedHeight - 6)}px`;
	};
	const onPointerDown = (event: PointerEvent) => {
		const target = event.target;
		if (target instanceof Node && !host.contains(target) && !trigger.contains(target)) close(false);
	};
	const onFocusIn = (event: FocusEvent) => {
		const target = event.target;
		if (target instanceof Node && !host.contains(target) && !trigger.contains(target)) close(false);
	};
	const close = (restoreFocus = false) => {
		if (closed) return;
		closed = true;
		unregisterDisconnect();
		document.removeEventListener('pointerdown', onPointerDown, true);
		document.removeEventListener('focusin', onFocusIn, true);
		window.removeEventListener('resize', place);
		window.removeEventListener('scroll', place, true);
		host.remove();
		trigger.setAttribute('aria-expanded', 'false');
		if (activeNoteSearch?.trigger === trigger) activeNoteSearch = null;
		if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
	};
	activeNoteSearch = { trigger, close };
	bindNoteSearchSurface(surface, data, close, selectNote);
	document.addEventListener('pointerdown', onPointerDown, true);
	document.addEventListener('focusin', onFocusIn, true);
	window.addEventListener('resize', place);
	window.addEventListener('scroll', place, true);
	unregisterDisconnect = onDisconnect(trigger, () => close(false));
	refreshIcons();
	place();
}

function openMobileNoteSearch(trigger: HTMLButtonElement, data: NotePage, selectNote: (noteId: string) => void): void {
	const dialog = createModalDialog('medium', 'notes-search-dialog');
	dialog.setAttribute('aria-label', locale === 'zh' ? '搜索便签' : 'Search notes');
	dialog.innerHTML = noteSearchSurfaceMarkup(data);
	trigger.setAttribute('aria-expanded', 'true');
	let unregisterDisconnect = () => {};
	let closed = false;
	const close = (restoreFocus = false) => {
		if (closed) return;
		closed = true;
		if (dialog.open) dialog.close('cancel');
		else dialog.dispatchEvent(new Event('close'));
		if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
	};
	activeNoteSearch = { trigger, close };
	bindNoteSearchSurface(dialog, data, close, selectNote);
	showModalDialog(dialog, {
		dismissOnBackdrop: true,
		onClose: () => {
			unregisterDisconnect();
			trigger.setAttribute('aria-expanded', 'false');
			if (activeNoteSearch?.trigger === trigger) activeNoteSearch = null;
		},
	});
	unregisterDisconnect = onDisconnect(trigger, () => close(false));
	refreshIcons();
}

function bindNoteSearchControl(content: HTMLElement, data: NotePage, selectNote: (noteId: string) => void): void {
	content.querySelectorAll<HTMLButtonElement>('[data-notes-search-toggle]').forEach((trigger) => {
		trigger.addEventListener('click', () => {
			if (activeNoteSearch?.trigger === trigger) {
				activeNoteSearch.close(true);
				return;
			}
			activeNoteSearch?.close(false);
			if (matchMedia(MOBILE_VIEWPORT_QUERY).matches) openMobileNoteSearch(trigger, data, selectNote);
			else openDesktopNoteSearch(trigger, data, selectNote);
		});
	});
	syncNoteSearchUi(data);
}

export function noteSortMenuMarkup(): string {
	const labels: Record<NoteSort, string> =
		locale === 'zh'
			? {
					'name-asc': '文件名 A-Z',
					'name-desc': '文件名 Z-A',
					'modified-desc': '修改时间：新到旧',
					'modified-asc': '修改时间：旧到新',
					'created-desc': '创建时间：新到旧',
					'created-asc': '创建时间：旧到新',
				}
			: {
					'name-asc': 'Name A-Z',
					'name-desc': 'Name Z-A',
					'modified-desc': 'Modified: newest',
					'modified-asc': 'Modified: oldest',
					'created-desc': 'Created: newest',
					'created-asc': 'Created: oldest',
				};
	return actionMenuMarkup({
		label: locale === 'zh' ? '排序方式' : 'Sort notes',
		icon: 'sort-asc',
		className: 'note-sort-menu',
		items: noteSortValues
			.map((value) =>
				menuItemMarkup({
					label: labels[value],
					className: noteSort === value ? 'selected' : undefined,
					trailingIcon: noteSort === value ? 'check' : undefined,
					attributes: {
						'data-note-sort-value': value,
						role: 'menuitemradio',
						'aria-checked': noteSort === value,
					},
				}),
			)
			.join(''),
	});
}

export function noteCardMarkup(note: Note, selected?: Note): string {
	const items = [
		menuItemMarkup({
			icon: 'folder-input',
			label: locale === 'zh' ? '移动到目录' : 'Move to folder',
			attributes: { 'data-note-card-move': note.id },
		}),
		menuItemMarkup({
			icon: note.pinned ? 'pin-off' : 'pin',
			label: note.pinned ? t('unpin') : t('pin'),
			attributes: { 'data-note-card-pin': note.id },
		}),
		menuItemMarkup({
			icon: 'archive',
			label: note.archived ? t('restore') : t('archive'),
			attributes: { 'data-note-card-archive': note.id },
		}),
		menuItemMarkup({
			icon: 'trash-2',
			label: t('delete'),
			className: 'danger',
			attributes: { 'data-note-card-delete': note.id },
		}),
	].join('');
	return `<article class="note-card ${note.id === selected?.id ? 'active' : ''}" draggable="true" data-note-card-id="${html(note.id)}">${controlButtonMarkup(
		{
			content: `
		<div class="note-card-title"><span class="note-card-leading" aria-hidden="true"><i data-lucide="${note.pinned ? 'pin' : 'file'}"></i></span><span class="note-card-label">${html(note.title)}</span></div>
	`,
			className: 'note-card-open',
			attributes: {
				'data-note': note.id,
				'aria-label': note.title || (locale === 'zh' ? '无标题便签' : 'Untitled note'),
			},
		},
	)}
	${actionMenuMarkup({ label: locale === 'zh' ? '更多操作' : 'More actions', items, className: 'note-card-actions' })}
	</article>`;
}

export function notesFolderSidebarMarkup(data: NotePage, selected?: Note): string {
	const caret = (expanded: boolean) =>
		`<i class="tree-caret-icon" data-lucide="${expanded ? 'chevron-down' : 'chevron-right'}" aria-hidden="true"></i>`;
	const notesByFolder = groupNotesByFolder(data.items, noteFolders);
	const notesFor = (folderId: string | null) => notesByFolder.get(folderId) ?? [];
	const selectedFolder = selected?.folderId && notesByFolder.has(selected.folderId) ? selected.folderId : null;
	const selectionKey = selected
		? `${notesSessionVersion}:${selected.archived}:${selectedFolder}:${selected.id}:${noteSort}:${selected.pinned}`
		: undefined;
	if (selected && selectionKey !== pagedSelection) {
		const scope = selected.archived ? 'archive' : (selectedFolder ?? 'root');
		const items = selected.archived ? (archivedNotesData?.items ?? []) : notesFor(selectedFolder);
		const index = items.findIndex((note) => note.id === selected.id);
		if (index >= 0) noteSidebarPages.set(scope, Math.floor(index / LIST_PAGE_SIZE));
	}
	pagedSelection = selectionKey;
	const pageFor = (scope: string, items: Note[]) => listPage(items.length, noteSidebarPages.get(scope));
	const visibleNotes = (scope: string, items: Note[]) => {
		const page = pageFor(scope, items);
		return items.slice(page.start, page.end);
	};
	type NoteTreeNode = {
		kind: 'folder' | 'note' | 'archive';
		key: string;
		name: string;
		expanded: boolean;
		loading: boolean;
		active: boolean;
		children: NoteTreeNode[];
		note?: Note;
	};
	const noteNodes = (items: Note[]): NoteTreeNode[] =>
		items.map((note) => ({
			kind: 'note',
			key: note.id,
			name: note.title,
			expanded: false,
			loading: false,
			active: note.id === selected?.id,
			children: [],
			note,
		}));
	const rootNotes = visibleNotes('root', notesFor(null));
	// Pinned root notes stay above folders; unpinned root notes stay below folders.
	const pinnedRootNotes = rootNotes.filter((note) => note.pinned);
	const unpinnedRootNotes = rootNotes.filter((note) => !note.pinned);
	const folderNode = (node: ReturnType<typeof buildNoteFolderTree>[number]): NoteTreeNode => {
		const folderNotes = notesFor(node.folder.id);
		const expanded = noteExpandedFolders.has(node.folder.id);
		const scope = noteScopeKey(node.folder.id, false);
		return {
			kind: 'folder',
			key: node.folder.id,
			name: node.folder.name,
			expanded,
			loading: expanded && noteScopesLoading.has(scope),
			active: selectedNoteFolderId === node.folder.id,
			children: expanded
				? [...node.children.map(folderNode), ...noteNodes(visibleNotes(node.folder.id, folderNotes))]
				: [],
		};
	};
	const folderTree = buildNoteFolderTree(noteFolders).map(folderNode);
	const archiveTree: NoteTreeNode[] = [
		{
			kind: 'archive',
			key: 'archive',
			name: t('archived'),
			expanded: archiveExpanded,
			loading: false,
			active: false,
			children: archiveExpanded ? noteNodes(visibleNotes('archive', archivedNotesData?.items ?? [])) : [],
		},
	];
	const renderFolderish = (nodes: NoteTreeNode[]) =>
		renderTreeNodes(
			nodes,
			(node) => node.children,
			(node, depth, children) => {
				if (node.kind === 'note') {
					return node.note ? noteCardMarkup(node.note, selected) : '';
				}
				const folder = node.kind === 'folder';
				const icon = folder
					? treeLeadingMarkup(node.expanded ? 'folder-open' : 'folder', node.expanded, node.loading)
					: caret(node.expanded);
				const actions = folder
					? actionMenuMarkup({
							label: locale === 'zh' ? '更多操作' : 'More actions',
							className: 'note-folder-actions',
							leading: iconButtonMarkup({
								icon: 'plus',
								label: t('newNote'),
								attributes: { 'data-new-note': node.key },
							}),
							items: [
								menuItemMarkup({
									icon: 'folder-input',
									label: locale === 'zh' ? '移动目录' : 'Move folder',
									attributes: { 'data-move-note-folder': node.key },
								}),
								menuItemMarkup({
									icon: 'pencil',
									label: locale === 'zh' ? '重命名' : 'Rename',
									attributes: { 'data-rename-note-folder': node.key },
								}),
								menuItemMarkup({
									icon: 'folder-minus',
									label: locale === 'zh' ? '解散' : 'Dissolve',
									className: 'danger',
									attributes: { 'data-delete-note-folder': node.key },
								}),
							].join(''),
						})
					: '';
				const drop = node.kind === 'archive' ? 'archive' : node.key;
				const draggable = folder ? ` draggable="true" data-note-folder-id="${html(node.key)}"` : '';
				children += node.expanded
					? paginationMarkup(
							node.key,
							pageFor(node.key, folder ? notesFor(node.key) : (archivedNotesData?.items ?? [])),
						)
					: '';
				const row = controlButtonMarkup({
					content: `${icon}<span>${html(node.name)}</span>`,
					className: 'collection-tree-row',
					attributes:
						node.kind === 'archive' ? { 'data-note-archived': true } : { 'data-note-folder-filter': node.key },
				});
				return `<div class="note-tree-node ${folder ? 'note-folder-card' : 'note-tree-special'} ${node.kind === 'archive' ? 'archive-tree-item' : ''} ${node.active ? 'active' : ''} ${node.expanded ? 'expanded' : ''}" data-note-folder-drop="${html(drop)}" style="--tree-depth:${depth}"${draggable}>${row}${actions}${node.expanded && children ? `<div class="notes-tree-children">${children}</div>` : ''}</div>`;
			},
			0,
			(node) => node.kind === 'note' || node.expanded,
		);
	const rootLoading = noteScopesLoading.has('root') || !noteScopesLoaded.has('root');
	const pinnedRootMarkup = pinnedRootNotes.length
		? `<div class="notes-tree-children notes-tree-root notes-tree-root-pinned" data-note-folder-drop="root">${pinnedRootNotes.map((note) => noteCardMarkup(note, selected)).join('')}</div>`
		: '';
	const unpinnedRootMarkup = `<div class="notes-tree-children notes-tree-root notes-tree-root-unpinned" data-note-folder-drop="root">${unpinnedRootNotes.map((note) => noteCardMarkup(note, selected)).join('')}</div>`;
	const folderMarkup = renderFolderish(folderTree);
	const archiveMarkup = renderFolderish(archiveTree);
	const newFolderLabel = locale === 'zh' ? '新建目录' : 'New folder';
	const refreshLabel = locale === 'zh' ? '同步便签' : 'Sync notes';
	const searchLabel = locale === 'zh' ? '搜索便签' : 'Search notes';
	const refresh = controlButtonMarkup({
		content: rootLoading ? spinnerMarkup : iconMarkup('refresh-cw'),
		className: 'row-action',
		label: refreshLabel,
		title: refreshLabel,
		attributes: { 'data-notes-refresh': true, 'data-command-id': 'notes.sync', 'aria-busy': rootLoading },
	});
	const tools = `<div class="notes-folder-tools sidebar-context-tools">${iconButtonMarkup({ icon: 'search', label: searchLabel, className: `row-action notes-search-trigger${noteSearchQuery.trim() ? ' selected' : ''}`, attributes: { 'data-notes-search-toggle': true, 'data-command-id': 'notes.search', 'aria-expanded': false, 'aria-haspopup': 'dialog', 'data-search-active': Boolean(noteSearchQuery.trim()) } })}${iconButtonMarkup({ icon: 'plus', label: t('newNote'), attributes: { 'data-new-note': true, 'data-command-id': 'notes.create' } })}${iconButtonMarkup({ icon: 'folder-plus', label: newFolderLabel, attributes: { 'data-new-note-folder': true } })}${noteSortMenuMarkup()}${refresh}</div>`;
	return workspaceSidebarMarkup({
		label: t('notes'),
		ariaLabel: locale === 'zh' ? '便签目录' : 'Note folders',
		tools,
		body: `${pinnedRootMarkup}${folderMarkup}${unpinnedRootMarkup}${paginationMarkup('root', pageFor('root', notesFor(null)))}${archiveMarkup}`,
		treeAttributes: { 'data-notes-tree': true },
		footer: notesLoadingMore ? `<div class="notes-load-status" aria-live="polite">${loadingMarkup(true)}</div>` : '',
	});
}

export function bindNotesFolders(content: HTMLElement, data: NotePage): void {
	const toggleFolder = (value: string, host?: Element | null) => {
		if (value === 'all' || value === 'root') {
			// Root is always visible; only clear the create-target marker.
			setSelectedNoteFolderId(value === 'root' ? null : undefined);
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			void ensureFolderNotesLoaded(null);
			return;
		}
		// Obsidian behavior: click expands a closed folder, click again collapses it.
		// Never auto-switch the open note when toggling folders.
		const collapse = () => {
			noteExpandedFolders.delete(value);
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			else void renderNotes(currentSelectedNoteId(), false);
		};
		if (noteExpandedFolders.has(value)) {
			collapseTreeBranch(host, '.notes-tree-children', collapse);
			return;
		}
		noteExpandedFolders.add(value);
		// Remember as create-target only; do not open/select any note.
		setSelectedNoteFolderId(value);
		if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		else void renderNotes(currentSelectedNoteId(), false);
		const nextHost = document.querySelector(`.note-tree-node[data-note-folder-drop="${CSS.escape(value)}"]`);
		expandTreeBranch(nextHost, '.notes-tree-children');
		// Intent: expanding a folder loads that folder's note index (not global recency).
		void ensureFolderNotesLoaded(value);
	};
	content
		.querySelectorAll<HTMLElement>('[data-note-folder-filter]')
		.forEach((button) =>
			button.addEventListener('click', () =>
				toggleFolder(button.dataset.noteFolderFilter ?? 'all', button.closest('.note-tree-node')),
			),
		);
	content.querySelector('[data-new-note-folder]')?.addEventListener('click', async () => {
		const name = await openTextDialog(
			locale === 'zh' ? '新建便签目录' : 'New note folder',
			locale === 'zh' ? '目录名称' : 'Folder name',
		);
		if (!name) return;
		try {
			const parentId = typeof selectedNoteFolderId === 'string' ? selectedNoteFolderId : null;
			if (!canCreateNoteFolder(noteFolders, parentId)) {
				toast(locale === 'zh' ? '目录层级不能超过 100 层' : 'Folders cannot be nested more than 100 levels');
				return;
			}
			const created = await api.createNoteFolder(name, parentId);
			noteFolders.push(created);
			setNoteFoldersLoaded(true);
			if (parentId) noteExpandedFolders.add(parentId);
			// Stay in the current view instead of jumping into the empty folder,
			// which made the note list look like it was wiped.
			if (notesData) paintNotes(notesData, currentSelectedNoteId());
		} catch (error) {
			toast(errorMessage(error));
		}
	});
	content.querySelectorAll<HTMLElement>('[data-rename-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.renameNoteFolder);
			if (!folder || noteFolderActionsInFlight.has(folder.id)) return;
			noteFolderActionsInFlight.add(folder.id);
			try {
				const name = await openTextDialog(
					locale === 'zh' ? '重命名便签目录' : 'Rename note folder',
					locale === 'zh' ? '目录名称' : 'Folder name',
					folder.name,
				);
				if (!name || name === folder.name) return;
				const updated = await queueNoteFolderMutation(folder.id, () =>
					api.updateNoteFolder(folder.id, { name }, folder.updatedAt),
				);
				Object.assign(folder, updated);
				if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			} catch (error) {
				toast(errorMessage(error));
			} finally {
				noteFolderActionsInFlight.delete(folder.id);
			}
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-delete-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.deleteNoteFolder);
			if (!folder) return;
			const lockedIds = [
				folder.id,
				...noteFolders.filter((candidate) => candidate.parentId === folder.id).map((candidate) => candidate.id),
			];
			if (lockedIds.some((folderId) => noteFolderActionsInFlight.has(folderId))) return;
			for (const folderId of lockedIds) noteFolderActionsInFlight.add(folderId);
			let rollback:
				| {
						folders: typeof noteFolders;
						notes: Map<Note, Pick<Note, 'folderId' | 'updatedAt'>>;
						expanded: Set<string>;
						scopes: Set<string>;
						selectedFolder: typeof selectedNoteFolderId;
				  }
				| undefined;
			try {
				await Promise.all(lockedIds.map(waitForNoteFolderMutation));
				if (
					!(await confirmAction(
						locale === 'zh' ? '解散便签目录？' : 'Dissolve note folder?',
						locale === 'zh'
							? '目录中的便签和子目录会移到上一级，不会被删除。'
							: 'Notes and subfolders will move up one level and will not be deleted.',
						locale === 'zh' ? '解散' : 'Dissolve',
					))
				)
					return;
				const noteSnapshots = new Map<Note, Pick<Note, 'folderId' | 'updatedAt'>>();
				for (const page of [notesData, archivedNotesData]) {
					for (const note of page?.items ?? []) {
						if (note.folderId === folder.id)
							noteSnapshots.set(note, { folderId: note.folderId, updatedAt: note.updatedAt });
					}
				}
				rollback = {
					folders: noteFolders.map((item) => ({ ...item })),
					notes: noteSnapshots,
					expanded: new Set(noteExpandedFolders),
					scopes: new Set(noteScopesLoaded),
					selectedFolder: selectedNoteFolderId,
				};
				const parentId = folder.parentId;
				const selectedId = currentSelectedNoteId();
				// Optimistic reparent so notes never disappear behind a global page-1 reload.
				if (notesData) {
					for (const note of notesData.items) {
						if (note.folderId === folder.id) note.folderId = parentId;
					}
				}
				for (const child of noteFolders) {
					if (child.parentId === folder.id) child.parentId = parentId;
				}
				if (parentId) {
					const parent = noteFolders.find((item) => item.id === parentId);
					if (parent) parent.noteCount += folder.noteCount;
				}
				setNoteFolders(noteFolders.filter((item) => item.id !== folder.id));
				noteExpandedFolders.delete(folder.id);
				if (parentId) noteExpandedFolders.add(parentId);
				if (selectedNoteFolderId === folder.id) setSelectedNoteFolderId(parentId ?? null);
				noteScopesLoaded.delete(folder.id);
				noteScopesLoaded.delete(noteScopeKey(parentId, false));
				if (notesData) {
					cacheNotes(notesData, false);
					paintNotes(notesData, selectedId);
				}
				await queueNoteFolderMutation(folder.id, () => api.deleteNoteFolder(folder.id, folder.updatedAt));
				await loadNoteFolders(true);
				await ensureFolderNotesLoaded(parentId, true);
				if (notesData) paintNotes(notesData, selectedId);
			} catch (error) {
				if (rollback) {
					setNoteFolders(rollback.folders);
					for (const [note, snapshot] of rollback.notes) Object.assign(note, snapshot);
					noteExpandedFolders.clear();
					for (const folderId of rollback.expanded) noteExpandedFolders.add(folderId);
					noteScopesLoaded.clear();
					for (const scope of rollback.scopes) noteScopesLoaded.add(scope);
					setSelectedNoteFolderId(rollback.selectedFolder);
					if (notesData) {
						cacheNotes(notesData, false);
						paintNotes(notesData, currentSelectedNoteId());
					}
				}
				toast(errorMessage(error));
				invalidateNoteCaches();
				await renderNotes(currentSelectedNoteId(), true);
			} finally {
				for (const folderId of lockedIds) noteFolderActionsInFlight.delete(folderId);
			}
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-move-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.moveNoteFolder);
			if (!folder || noteFolderActionsInFlight.has(folder.id)) return;
			noteFolderActionsInFlight.add(folder.id);
			let destination: string | null | undefined;
			try {
				destination = await openFolderDialog(
					locale === 'zh' ? '移动目录' : 'Move folder',
					noteFolders,
					folder.parentId ?? null,
					new Set([folder.id, ...noteFolderDescendantIds(noteFolders, folder.id)]),
				);
			} finally {
				noteFolderActionsInFlight.delete(folder.id);
			}
			if (destination === undefined || destination === (folder.parentId ?? null)) return;
			moveNoteFolderOptimistically(folder.id, destination);
		}),
	);
	const moveNote = (noteId: string, destination: string) => {
		const source = data.items.some((item) => item.id === noteId) ? data : archivedNotesData;
		const note = source?.items.find((item) => item.id === noteId);
		if (!note) return;
		// Reordering inside the same folder is not supported; only cross-folder / archive moves apply.
		if (destination === 'archive') {
			if (note.archived) return;
		} else if (destination === 'root') {
			if (!note.archived && (note.folderId ?? null) === null) return;
		} else if (!note.archived && note.folderId === destination) {
			return;
		}
		const changes: NoteChanges =
			destination === 'archive'
				? { archived: true }
				: { archived: false, folderId: destination === 'root' ? null : destination };
		// optimisticallyUpdateNote bumps updatedAt so the note sorts by edit time in the target folder.
		const leftCurrentView = optimisticallyUpdateNote(source ?? data, note, changes);
		if (typeof changes.folderId === 'string') {
			for (const folder of noteFolderPath(noteFolders, changes.folderId)) noteExpandedFolders.add(folder.id);
		}
		const selectedId = currentSelectedNoteId();
		if (leftCurrentView && selectedId === note.id && notesData) paintNotes(notesData);
		else {
			if (notesData) replaceNotesSidebar(notesData, selectedId);
			if (selectedId === note.id) syncNoteMetadata(note);
		}
	};
	const moveFolder = (folderId: string, destination: string) => {
		const folder = noteFolders.find((item) => item.id === folderId);
		if (!folder || destination === 'archive' || noteFolderActionsInFlight.has(folderId)) return;
		const parentId = destination === 'root' ? null : destination;
		moveNoteFolderOptimistically(folderId, parentId);
	};
	content.querySelectorAll<HTMLElement>('[data-note-folder-id]').forEach((folderNode) => {
		folderNode.addEventListener('dragstart', (event) => {
			if ((event.target as HTMLElement).closest('[data-note-folder-id]') !== folderNode) return;
			if ((event.target as HTMLElement).closest('[data-note-card-id]')) return;
			setDraggingNoteFolderId(folderNode.dataset.noteFolderId ?? null);
			event.dataTransfer?.setData('text/x-truespace-note-folder', draggingNoteFolderId ?? '');
			if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			folderNode.classList.add('dragging');
		});
		folderNode.addEventListener('dragend', () => {
			if (!folderNode.classList.contains('dragging')) return;
			setDraggingNoteFolderId(null);
			folderNode.classList.remove('dragging');
		});
	});
	content.querySelectorAll<HTMLElement>('[data-note-folder-drop]').forEach((target) => {
		target.addEventListener('dragover', (event) => {
			const destination = target.dataset.noteFolderDrop;
			if (
				draggingNoteFolderId &&
				(!destination ||
					destination === 'archive' ||
					(destination !== 'root' && !canMoveNoteFolder(noteFolders, draggingNoteFolderId, destination)))
			)
				return;
			event.preventDefault();
			event.stopPropagation();
			target.classList.add('drag-over');
		});
		target.addEventListener('dragleave', () => target.classList.remove('drag-over'));
		target.addEventListener('drop', (event) => {
			event.preventDefault();
			event.stopPropagation();
			target.classList.remove('drag-over');
			const destination = target.dataset.noteFolderDrop;
			const folderId = event.dataTransfer?.getData('text/x-truespace-note-folder') || draggingNoteFolderId;
			if (folderId && destination && destination !== 'archive') {
				moveFolder(folderId, destination);
				return;
			}
			const noteId = event.dataTransfer?.getData('text/x-truespace-note');
			if (noteId && destination) moveNote(noteId, destination);
		});
	});
	const tree = content.querySelector<HTMLElement>('[data-notes-tree]');
	tree?.addEventListener('dragover', (event) => {
		if ((event.target as HTMLElement).closest('[data-note-folder-drop]')) return;
		event.preventDefault();
		tree.classList.add('root-drag-over');
	});
	tree?.addEventListener('dragleave', (event) => {
		if (!tree.contains(event.relatedTarget as Node | null)) tree.classList.remove('root-drag-over');
	});
	tree?.addEventListener('drop', (event) => {
		if ((event.target as HTMLElement).closest('[data-note-folder-drop]')) return;
		event.preventDefault();
		tree.classList.remove('root-drag-over');
		const folderId = event.dataTransfer?.getData('text/x-truespace-note-folder') || draggingNoteFolderId;
		if (folderId) moveFolder(folderId, 'root');
		else {
			const noteId = event.dataTransfer?.getData('text/x-truespace-note');
			if (noteId) moveNote(noteId, 'root');
		}
	});
}

export function bindNotesNavigation(content: HTMLElement): void {
	content.querySelectorAll<HTMLElement>('[data-note-archived]').forEach((node) =>
		node.addEventListener('click', () => {
			const host = node.closest('.note-tree-node');
			const nextExpanded = !archiveExpanded;
			const apply = () => {
				setArchiveExpanded(nextExpanded);
				if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
				if (nextExpanded) {
					void loadArchivedNotes();
					expandTreeBranch(document.querySelector('.archive-tree-item'), '.notes-tree-children');
				}
			};
			if (archiveExpanded) {
				collapseTreeBranch(host, '.notes-tree-children', apply);
				return;
			}
			apply();
		}),
	);
}

export function bindNoteSidebar(content: HTMLElement, data: NotePage, selected?: Note): void {
	bindPagination(content, (scope, index) => {
		noteSidebarPages.set(scope, index);
		replaceNotesSidebar(data, selected?.id);
	});
	const noteFor = (noteId: string | undefined) =>
		data.items.find((item) => item.id === noteId) ?? archivedNotesData?.items.find((item) => item.id === noteId);
	const openNote = (noteId: string | undefined) => {
		const requestedPath = noteId ? `/notes/${encodeURIComponent(noteId)}` : '';
		const note =
			data.items.find((item) => item.id === noteId) ?? archivedNotesData?.items.find((item) => item.id === noteId);
		// Only a note click switches the open document; also reveal its folder.
		if (note) {
			history.pushState({}, '', requestedPath);
			if (note.folderId && knownNoteFolderIds().has(note.folderId)) {
				for (const folder of noteFolderPath(noteFolders, note.folderId)) noteExpandedFolders.add(folder.id);
				setSelectedNoteFolderId(note.folderId);
			} else {
				setSelectedNoteFolderId(null);
			}
			if (note.archived) setArchiveExpanded(true);
			if (noteContentLoaded.has(note.id)) {
				paintNotes(note.archived ? (archivedNotesData ?? data) : (notesData ?? data), note.id, true);
				return;
			}
			// Keep the current document visible while the selected note body is hydrated.
			if (notesData) replaceNotesSidebar(notesData, note.id);
			void ensureNoteContent(note).then((full) => {
				if (location.pathname === requestedPath && pageFromPath() === 'notes' && noteContentLoaded.has(full.id)) {
					paintNotes(full.archived ? (archivedNotesData ?? data) : (notesData ?? data), full.id, true);
				}
			});
			return;
		}
		if (noteId) {
			history.pushState({}, '', requestedPath);
			void fetchNoteForNavigation(noteId, () => location.pathname === requestedPath && pageFromPath() === 'notes')
				.then((full) => {
					if (!full) return;
					if (full.archived) {
						setArchiveExpanded(true);
						paintNotes(notesData ?? emptyNotePage(), full.id, true);
					} else {
						paintNotes(notesData!, full.id, true);
					}
				})
				.catch((error) => toast(errorMessage(error)));
		}
	};
	bindNoteSearchControl(content, data, openNote);
	content.querySelectorAll<HTMLElement>('[data-note]').forEach((node) => {
		node.addEventListener('click', () => openNote(node.dataset.note));
	});
	content.querySelectorAll<HTMLElement>('[data-note-card-id]').forEach((card) => {
		card.addEventListener('dragstart', (event) => {
			event.dataTransfer?.setData('text/x-truespace-note', card.dataset.noteCardId!);
			if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			card.classList.add('dragging');
		});
		card.addEventListener('dragend', () => card.classList.remove('dragging'));
	});
	const updateFromCard = (noteId: string, changes: NoteChanges): void => {
		const source = data.items.some((item) => item.id === noteId) ? data : archivedNotesData;
		const note = source?.items.find((item) => item.id === noteId);
		if (!note) return;
		const leftCurrentView = optimisticallyUpdateNote(source ?? data, note, changes);
		if (typeof changes.folderId === 'string') {
			for (const folder of noteFolderPath(noteFolders, changes.folderId)) noteExpandedFolders.add(folder.id);
		}
		const selectedId = currentSelectedNoteId();
		if (leftCurrentView && selectedId === note.id && notesData) paintNotes(notesData);
		else {
			if (notesData) replaceNotesSidebar(notesData, selectedId);
			if (changes.pinned !== undefined && selectedId === note.id) syncNotePinControls(note);
			if ((changes.folderId !== undefined || changes.archived !== undefined) && selectedId === note.id)
				syncNoteMetadata(note);
		}
	};
	content.querySelectorAll<HTMLElement>('[data-note-card-pin]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardPin);
			if (note) updateFromCard(note.id, { pinned: !note.pinned });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-move]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardMove);
			if (!note) return;
			const destination = await openFolderDialog(
				locale === 'zh' ? '移动便签' : 'Move note',
				noteFolders,
				note.folderId ?? null,
			);
			if (destination === undefined || (!note.archived && destination === (note.folderId ?? null))) return;
			updateFromCard(note.id, { archived: false, folderId: destination });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-archive]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardArchive);
			if (note) updateFromCard(note.id, { archived: !note.archived });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-delete]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardDelete);
			if (note) void deleteNote(note);
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-sort-value]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const value = button.dataset.noteSortValue as NoteSort;
			if (!noteSortValues.includes(value)) return;
			setNoteSort(value);
			trySetLocalStorage('r2_note_sort', value);
			sortNotes(data.items);
			if (archivedNotesData) sortNotes(archivedNotesData.items);
			closeActionMenus();
			paintNotes(notesData ?? data, currentSelectedNoteId());
		}),
	);
	bindNotesFolders(content, data);
	content.querySelectorAll<HTMLElement>('[data-new-note]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const now = new Date().toISOString();
			const requestedFolderId = button.dataset.newNote?.trim();
			const folderId = requestedFolderId || (typeof selectedNoteFolderId === 'string' ? selectedNoteFolderId : null);
			if (folderId) noteExpandedFolders.add(folderId);
			const note: Note = {
				id: crypto.randomUUID(),
				title: locale === 'zh' ? '无标题便签' : 'Untitled note',
				content: '',
				pinned: false,
				archived: false,
				createdAt: now,
				updatedAt: now,
				accessedAt: now,
				folderId,
			};
			if (!canRetainAdditionalNote(note)) {
				toast(locale === 'zh' ? '便签数据已达到浏览器安全上限' : 'Notes reached the browser safety limit');
				return;
			}
			if (!notesData) {
				setNotesData({ items: [note], page: 1, pageSize: 50, total: 1, hasMore: false });
			} else {
				notesData.items.unshift(note);
				notesData.total += 1;
				sortNotes(notesData.items);
			}
			invalidateRetainedNoteBudget();
			noteContentLoaded.add(note.id);
			if (folderId) {
				const folder = noteFolders.find((item) => item.id === folderId);
				if (folder) folder.noteCount += 1;
			}
			invalidateNoteCaches();
			cacheNotes(notesData!, false);
			paintNotes(notesData!, note.id, true);
			void trackNoteNetworkOp(
				api.createNote(note.title, note.content, folderId, note.id).catch((error) => {
					// Roll back the optimistic note if the server rejects creation.
					if (notesData) {
						notesData.items = notesData.items.filter((item) => item.id !== note.id);
						notesData.total = Math.max(0, notesData.total - 1);
						if (folderId) {
							const folder = noteFolders.find((item) => item.id === folderId);
							if (folder) folder.noteCount = Math.max(0, folder.noteCount - 1);
						}
						cacheNotes(notesData, false);
						paintNotes(notesData, currentSelectedNoteId());
					}
					toast(errorMessage(error));
				}),
			);
		}),
	);
	const list = content.querySelector<HTMLElement>('[data-notes-tree]');
	list?.addEventListener(
		'scroll',
		(event) => {
			setNotesTreeScrollTop(list.scrollTop);
			if (!event.isTrusted || list.scrollHeight - list.scrollTop - list.clientHeight > 120) return;
			void loadMoreNotes(selected?.id, list.scrollTop);
		},
		{ passive: true },
	);
}

document.addEventListener('truespace:command:notes-create', () => {
	document.querySelector<HTMLElement>('[data-new-note]')?.click();
});
document.addEventListener('truespace:command:notes-search', () => {
	const triggers = [...document.querySelectorAll<HTMLButtonElement>('[data-notes-search-toggle]')];
	(triggers.find((trigger) => trigger.offsetParent !== null) ?? triggers[0])?.click();
});
document.addEventListener('truespace:command:notes-sync', () => {
	document.querySelector<HTMLElement>('[data-notes-refresh]')?.click();
});
