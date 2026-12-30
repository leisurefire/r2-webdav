import { bookmarksText } from '../i18n/bookmarks';
import { dateFormatter } from '../i18n/format';
import { bindCollectionTools, collectionToolsMarkup, type CollectionView } from '../ui/collectionView';
import { tryGetLocalStorage, trySetLocalStorage } from '../utils/storage';
import type { BookmarkHub } from '@r2-webdav/shared-types';
import '../styles/bookmarks.css';
import { errorMessage, html, pageFromPath, refreshIcons, shell, sidebarContext, toast } from '../shell';
import { api } from '../api/client';
import { BOOKMARK_FILE } from '../bookmarks/backup';
import { importBookmarkFile } from '../bookmarks/import';
import { locale, t } from '../i18n';
import {
	collapseTreeBranch,
	controlButtonMarkup,
	buttonMarkup,
	errorBannerMarkup,
	expandTreeBranch,
	iconMarkup,
	iconToolbarMarkup,
	inputMarkup,
	optionMarkup,
	renderTreeNodes,
	showTreePathHighlight,
	selectMarkup,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { withControlsBusy } from '../ui/controls';
import { collectionSearchMarkup, prepareCollectionPaint } from '../ui/collectionSearch';
import { bindCollectionResults } from '../ui/collectionResults';
import { bookmarkTools, readBookmarkSort, sortedBookmarks } from '../bookmarks/view';
import { enhanceSelect } from '../ui/dropdown';
import {
	bookmarkHub,
	bookmarkLoadError,
	hydrateBookmarks,
	needsBookmarkRefresh,
	pullBookmarks,
} from '../bookmarks/store';
import { buildBookmarkFolderTree, type BookmarkCard, type BookmarkFolder } from '../bookmarks/model';
import { registerSessionDataReset } from '../sessionLifecycle';

let selectedBookmarkFolderKey = '';
let bookmarkSearchQuery = '';
let bookmarkPage = { key: '', index: 0 };
let bookmarkSort = readBookmarkSort();
let bookmarkView: CollectionView = tryGetLocalStorage('r2_bookmark_view') === 'list' ? 'list' : 'grid';
export const bookmarkExpandedFolders = new Set<string>();
let bookmarkTreeHighlightPending: string | undefined;
let cachedBookmarkHub: BookmarkHub | null | undefined;
let cachedBookmarkLocale = '';
let cachedBookmarkTree: BookmarkFolder | null = null;
const bookmarkFolderOptionsCache = new WeakMap<BookmarkFolder, BookmarkFolder[]>();
let linksRenderRequest = 0;
let bookmarkSession = 0;
let importing = false;
registerSessionDataReset(() => {
	linksRenderRequest += 1;
	bookmarkSession += 1;
	importing = false;
	selectedBookmarkFolderKey = '';
	bookmarkSearchQuery = '';
	bookmarkPage = { key: '', index: 0 };
	bookmarkSort = readBookmarkSort();
	bookmarkView = tryGetLocalStorage('r2_bookmark_view') === 'list' ? 'list' : 'grid';
	bookmarkExpandedFolders.clear();
	bookmarkTreeHighlightPending = undefined;
	cachedBookmarkHub = undefined;
	cachedBookmarkTree = null;
});

export function bookmarkFolderTree(): BookmarkFolder {
	if (cachedBookmarkTree && cachedBookmarkHub === bookmarkHub && cachedBookmarkLocale === locale) {
		return cachedBookmarkTree;
	}
	cachedBookmarkHub = bookmarkHub;
	cachedBookmarkLocale = locale;
	cachedBookmarkTree = buildBookmarkFolderTree(bookmarkHub, {
		all: bookmarksText('all'),
		untitled: bookmarksText('untitled'),
	});
	return cachedBookmarkTree;
}

export function bookmarkCardMarkup(card: BookmarkCard, formatter = dateFormatter({})): string {
	const path = card.path.filter(Boolean).join(' / ');
	const date = card.dateModified ? new Date(card.dateModified) : null;
	return `<a class="file-card bookmark-card" href="${html(card.url)}" target="_blank" rel="noopener noreferrer" title="${html(card.title || card.url)}">
		<span class="file-card-open"><span class="file-card-icon" aria-hidden="true"><i data-lucide="bookmark"></i></span><span class="file-card-copy"><span class="bookmark-card-name"><strong>${html(card.title || card.domain || card.url)}</strong><span class="bookmark-url">${html(card.url)}</span></span><span class="file-card-meta"><span class="file-card-size" title="${html(path)}">${html(path)}</span><time class="file-card-date"${date ? ` datetime="${date.toISOString()}"` : ''}>${date ? formatter.format(date) : ''}</time></span></span></span>
	</a>`;
}

export function bookmarkPathMarkup(folder: BookmarkFolder): string {
	const path = folder.path;
	const rootLabel = bookmarksText('all');
	const crumbs = [
		controlButtonMarkup({
			content: rootLabel,
			className: `bookmark-path-item ${path.length ? '' : 'current'}`,
			attributes: { 'data-bookmark-path': '', 'aria-current': path.length ? undefined : 'page' },
		}),
	];
	path.forEach((name, index) => {
		const target = folder.pathKeys[index];
		crumbs.push(iconMarkup('chevron-right', 'bookmark-path-separator'));
		crumbs.push(
			controlButtonMarkup({
				content: html(name),
				className: `bookmark-path-item ${index === path.length - 1 ? 'current' : ''}`,
				attributes: { 'data-bookmark-path': target, 'aria-current': index === path.length - 1 ? 'page' : undefined },
			}),
		);
	});
	return `<nav class="collection-path bookmark-path ${path.length ? '' : 'is-root'}" aria-label="${bookmarksText('path')}">${crumbs.join('')}</nav>`;
}

export function bookmarkFolderOptions(root: BookmarkFolder): BookmarkFolder[] {
	const cached = bookmarkFolderOptionsCache.get(root);
	if (cached) return cached;
	const result: BookmarkFolder[] = [root];
	const append = (folder: BookmarkFolder) => {
		for (const child of folder.folders) {
			result.push(child);
			append(child);
		}
	};
	append(root);
	bookmarkFolderOptionsCache.set(root, result);
	return result;
}

export function bookmarkFolderTreeMarkup(root: BookmarkFolder, selectedKey: string): string {
	return renderTreeNodes(
		root.folders,
		(folder) => folder.folders,
		(folder, depth, children) => {
			const hasChildren = folder.folders.length > 0;
			const active = folder.key === selectedKey;
			const expanded = hasChildren && bookmarkExpandedFolders.has(folder.key);
			const row = controlButtonMarkup({
				content: `${treeLeadingMarkup(expanded ? 'folder-open' : 'folder', expanded)}<span>${html(folder.name)}</span>`,
				className: 'collection-tree-row',
				attributes: { 'data-bookmark-folder': folder.key, 'data-bookmark-has-children': hasChildren },
			});
			return `<div class="note-tree-node note-folder-card ${active ? 'active' : ''} ${expanded ? 'expanded' : ''}" style="--tree-depth:${depth}">${row}${expanded && children ? `<div class="notes-tree-children">${children}</div>` : ''}</div>`;
		},
		0,
		(folder) => bookmarkExpandedFolders.has(folder.key),
	);
}

function bookmarkFolderByKey(root: BookmarkFolder, key: string): BookmarkFolder | null {
	if (!key || root.key === key) return root;
	for (const folder of root.folders) {
		const found = bookmarkFolderByKey(folder, key);
		if (found) return found;
	}
	return null;
}

export function expandBookmarkAncestors(folder: BookmarkFolder): void {
	for (const key of folder.pathKeys.slice(0, -1)) bookmarkExpandedFolders.add(key);
}

export function paintBookmarkView(): void {
	const content = document.querySelector<HTMLDivElement>('#page-content');
	if (!content || pageFromPath() !== 'links') return;
	const root = bookmarkFolderTree();
	const folder = bookmarkFolderByKey(root, selectedBookmarkFolderKey) ?? root;
	if (folder === root) selectedBookmarkFolderKey = '';
	const cards = folder.allLinks;
	if (bookmarkPage.key !== folder.key) bookmarkPage = { key: folder.key, index: 0 };
	const context = sidebarContext();
	const location = bookmarkPage;
	const restore = prepareCollectionPaint(content, context, location, () => {
		if (location === bookmarkPage) paintBookmarkView();
	});
	if (!restore) return;
	const selectedFolderKey = folder.key;
	if (selectedFolderKey) expandBookmarkAncestors(folder);
	const folderOptions = bookmarkFolderOptions(root)
		.map((item) =>
			optionMarkup({
				value: item.key,
				selected: item.key === selectedFolderKey,
				label: item.path.length ? item.path.join(' / ') : item.name,
			}),
		)
		.join('');
	const folderTree = bookmarkFolderTreeMarkup(root, selectedFolderKey);
	const refreshButton = {
		icon: 'refresh-cw',
		label: bookmarksText('refresh'),
		attributes: { 'data-links-refresh': true, 'data-command-id': 'links.refresh' },
	};
	const actions = [
		{
			icon: 'upload',
			label: bookmarksText('import'),
			attributes: { 'data-bookmark-import': true, disabled: importing },
		},
		...(bookmarkHub
			? [{ icon: 'download', label: bookmarksText('export'), attributes: { 'data-bookmark-download': true } }]
			: []),
		refreshButton,
	];
	const tools = bookmarkTools(bookmarkView, bookmarkSort);
	content.innerHTML = `<div class="links-layout"><div class="bookmarks-main">
		<div class="bookmark-topbar workspace-top-row collection-topbar">
			<div class="collection-location">
				<div class="bookmark-folder-select-wrap">${selectMarkup({ options: folderOptions, className: 'input bookmark-folder-select', attributes: { 'aria-label': bookmarksText('chooseFolder') } })}</div>
				${bookmarkPathMarkup(folder)}
				<span class="collection-count" role="status"></span>
			</div>
			${iconToolbarMarkup(actions, 'page-context-tools mobile-only-tools')}
			${inputMarkup({ type: 'file', attributes: { 'data-bookmark-file': true, hidden: true, accept: '.json,application/json' } })}
			${collectionToolsMarkup(tools)}
			${collectionSearchMarkup('links', bookmarksText('search'), bookmarkSearchQuery)}
		</div>
		${bookmarkLoadError ? errorBannerMarkup(bookmarkLoadError) : ''}
		<div class="file-browser-body bookmark-browser-body" data-bookmark-view-mode="${bookmarkView}"></div>
		<div class="collection-footer"></div>
	</div></div>`;
	if (context)
		context.innerHTML = workspaceSidebarMarkup({
			label: t('links'),
			ariaLabel: bookmarksText('folders'),
			tools: iconToolbarMarkup(actions),
			body: `<div class="note-tree-node note-folder-card ${folder === root ? 'active' : ''} expanded">${controlButtonMarkup({ content: `${treeLeadingMarkup('bookmark', true)}<span>${bookmarksText('all')}</span>`, className: 'collection-tree-row', attributes: { 'data-bookmark-folder': '', 'data-bookmark-has-children': root.folders.length > 0, style: '--tree-depth:0' } })}${folderTree ? `<div class="notes-tree-children">${folderTree}</div>` : ''}</div>`,
		});
	refreshIcons();
	const folderSelect = content.querySelector<HTMLSelectElement>('.bookmark-folder-select');
	if (folderSelect) enhanceSelect(folderSelect, { className: 'bookmark-folder-custom-select' });
	const formatter = dateFormatter({});
	const results = bindCollectionResults(content, {
		scope: 'links',
		location,
		items: sortedBookmarks(cards, bookmarkSort),
		query: bookmarkSearchQuery,
		index: bookmarkPage.index,
		columns: [bookmarksText('name'), bookmarksText('folder'), bookmarksText('modified')],
		searchText: (card) => `${card.title} ${card.url} ${card.domain} ${card.path.join(' ')}`,
		card: (card) => bookmarkCardMarkup(card, formatter),
		noMatches: bookmarksText('noMatches'),
		empty: {
			message: folder === root ? bookmarksText('empty') : bookmarksText('emptyFolder'),
			description: folder === root ? bookmarksText('emptyHint') : bookmarksText('emptyFolderHint'),
			icon: 'bookmark',
			action: buttonMarkup({
				label: folder === root ? bookmarksText('import') : bookmarksText('all'),
				icon: folder === root ? 'upload' : 'bookmark',
				tone: folder === root ? 'primary' : 'neutral',
				attributes: { 'data-bookmark-empty-action': true },
			}),
		},
		onChange: (query, index) => {
			bookmarkSearchQuery = query;
			bookmarkPage.index = index;
		},
	});
	restore();
	const input = content.querySelector<HTMLInputElement>('[data-bookmark-file]')!;
	const controls = (selector: string) =>
		[content, context].flatMap((root) => [...(root?.querySelectorAll<HTMLButtonElement>(selector) ?? [])]);
	for (const button of controls('[data-bookmark-import]')) button.addEventListener('click', () => input.click());
	for (const button of controls('[data-bookmark-download]'))
		button.addEventListener('click', () => {
			void withControlsBusy([button], () => api.download(BOOKMARK_FILE)).catch((error) => toast(errorMessage(error)));
		});
	content.querySelector('.collection-empty')!.addEventListener('click', (event) => {
		if (!(event.target instanceof Element && event.target.closest('[data-bookmark-empty-action]'))) return;
		if (folder === root) {
			if (!importing) input.click();
		} else {
			selectedBookmarkFolderKey = '';
			paintBookmarkView();
		}
	});
	input.addEventListener('change', async () => {
		const file = input.files?.[0];
		input.value = '';
		if (!file || importing) return;
		const session = bookmarkSession;
		importing = true;
		try {
			const imported = await withControlsBusy(
				controls('[data-bookmark-import], [data-bookmark-empty-action], [data-links-refresh]'),
				() => importBookmarkFile(file, () => session === bookmarkSession),
			);
			if (!imported || session !== bookmarkSession) return;
			selectedBookmarkFolderKey = '';
			bookmarkPage = { key: '', index: 0 };
			bookmarkSearchQuery = '';
			bookmarkExpandedFolders.clear();
			bookmarkTreeHighlightPending = undefined;
			toast(bookmarksText('imported'));
			importing = false;
			paintBookmarkView();
		} catch (error) {
			if (session === bookmarkSession) toast(errorMessage(error));
		} finally {
			if (session === bookmarkSession) {
				importing = false;
				for (const button of document.querySelectorAll<HTMLButtonElement>('[data-bookmark-import]'))
					button.disabled = false;
			}
		}
	});
	bindCollectionTools(content, tools, (view, sort) => {
		if (sort !== bookmarkSort) results.reorder(sortedBookmarks(cards, sort));
		bookmarkView = view;
		bookmarkSort = sort;
		trySetLocalStorage('r2_bookmark_view', view);
		trySetLocalStorage('r2_bookmark_sort', sort);
	});
	const path = content.querySelector<HTMLElement>('.bookmark-path');
	if (path) path.scrollLeft = path.scrollWidth;
	if (bookmarkTreeHighlightPending !== undefined && context) {
		const pendingKey = bookmarkTreeHighlightPending;
		const target = [...context.querySelectorAll<HTMLElement>('[data-bookmark-folder]')].find(
			(button) => button.dataset.bookmarkFolder === pendingKey,
		);
		if (target) {
			bookmarkTreeHighlightPending = undefined;
			requestAnimationFrame(() => showTreePathHighlight(target));
		}
	}
	context?.querySelectorAll<HTMLElement>('[data-bookmark-folder]').forEach((button) =>
		button.addEventListener('click', () => {
			const key = button.dataset.bookmarkFolder ?? '';
			const node = button.closest('.note-tree-node');
			const wasExpanded = Boolean(node?.classList.contains('expanded'));
			const apply = () => {
				const expanding = key && button.dataset.bookmarkHasChildren === 'true' && !wasExpanded;
				if (key && button.dataset.bookmarkHasChildren === 'true') {
					if (wasExpanded) bookmarkExpandedFolders.delete(key);
					else bookmarkExpandedFolders.add(key);
				}
				const selectedFolder = bookmarkFolderByKey(root, key);
				if (selectedFolder) expandBookmarkAncestors(selectedFolder);
				selectedBookmarkFolderKey = key;
				paintBookmarkView();
				if (expanding) {
					const nextHost = [...(sidebarContext()?.querySelectorAll<HTMLElement>('[data-bookmark-folder]') ?? [])]
						.find((item) => item.dataset.bookmarkFolder === key)
						?.closest('.note-tree-node');
					expandTreeBranch(nextHost, '.notes-tree-children');
				}
			};
			if (key && button.dataset.bookmarkHasChildren === 'true' && wasExpanded) {
				collapseTreeBranch(node, '.notes-tree-children', apply);
				return;
			}
			apply();
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-bookmark-path]').forEach((button) =>
		button.addEventListener('click', () => {
			const key = button.dataset.bookmarkPath ?? '';
			bookmarkTreeHighlightPending = key;
			selectedBookmarkFolderKey = key;
			paintBookmarkView();
		}),
	);
	folderSelect?.addEventListener('change', (event) => {
		const key = (event.target as HTMLSelectElement).value;
		selectedBookmarkFolderKey = key;
		paintBookmarkView();
	});
	const refreshButtons = controls('[data-links-refresh]');
	for (const button of refreshButtons)
		button.addEventListener('click', () => {
			void withControlsBusy(refreshButtons, () => renderLinks(true));
		});
}

export async function renderLinks(forceSync = false): Promise<void> {
	if (pageFromPath() !== 'links') return;
	const requestId = ++linksRenderRequest;
	if (!document.querySelector('.links-layout')) shell('links');
	hydrateBookmarks();
	if (forceSync || needsBookmarkRefresh()) {
		if (!forceSync && bookmarkHub) paintBookmarkView();
		await pullBookmarks(forceSync);
	}
	if (requestId !== linksRenderRequest || pageFromPath() !== 'links') return;
	paintBookmarkView();
}

document.addEventListener('truespace:bookmark-file-changed', () => {
	if (pageFromPath() === 'links') void renderLinks(true);
});

document.addEventListener('truespace:command:links-search', () => {
	document.querySelector<HTMLInputElement>('[data-links-search]')?.focus();
});
document.addEventListener('truespace:command:links-refresh', () => {
	document.querySelector<HTMLElement>('[data-links-refresh]')?.click();
});
