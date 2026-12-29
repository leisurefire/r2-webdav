import { formatDate } from '../i18n/format';
import { collectionViewToggleMarkup, type CollectionView } from '../ui/collectionView';
import { tryGetLocalStorage, trySetLocalStorage } from '../utils/storage';
import type { BookmarkHub } from '@r2-webdav/shared-types';
import '../styles/bookmarks.css';
import { html, pageFromPath, refreshIcons, shell, sidebarContext } from '../shell';
import { locale, t } from '../i18n';
import {
	collapseTreeBranch,
	controlButtonMarkup,
	emptyStateMarkup,
	errorBannerMarkup,
	expandTreeBranch,
	iconMarkup,
	iconToolbarMarkup,
	optionMarkup,
	renderTreeNodes,
	showTreePathHighlight,
	selectMarkup,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { withControlsBusy } from '../ui/controls';
import { bindCollectionSearch, collectionSearchMarkup } from '../ui/collectionSearch';
import { enhanceSelect } from '../ui/dropdown';
import { bookmarkHub, bookmarkLoadError, pullBookmarks } from '../bookmarks/store';
import { buildBookmarkFolderTree, type BookmarkCard, type BookmarkFolder } from '../bookmarks/model';
import { registerSessionDataReset } from '../sessionLifecycle';

let selectedBookmarkFolderKey = '';
let bookmarkSearchQuery = '';
let bookmarkView: CollectionView = tryGetLocalStorage('r2_bookmark_view') === 'list' ? 'list' : 'grid';
export const bookmarkExpandedFolders = new Set<string>();
let bookmarkTreeHighlightPending: string | undefined;
let cachedBookmarkHub: BookmarkHub | null | undefined;
let cachedBookmarkLocale = '';
let cachedBookmarkTree: BookmarkFolder | null = null;
const bookmarkFolderOptionsCache = new WeakMap<BookmarkFolder, BookmarkFolder[]>();
let linksRenderRequest = 0;
registerSessionDataReset(() => {
	linksRenderRequest += 1;
	selectedBookmarkFolderKey = '';
	bookmarkSearchQuery = '';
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
		all: locale === 'zh' ? '全部书签' : 'All bookmarks',
		untitled: locale === 'zh' ? '未命名文件夹' : 'Untitled folder',
	});
	return cachedBookmarkTree;
}

export function bookmarkCardMarkup(card: BookmarkCard): string {
	const searchable = `${card.title} ${card.url} ${card.domain} ${card.path.join(' ')}`.toLocaleLowerCase();
	const path = card.path.filter(Boolean).join(' / ');
	const date = card.dateModified ? new Date(card.dateModified) : null;
	return `<a class="file-card bookmark-card" data-bookmark-search-value="${html(searchable)}" href="${html(card.url)}" target="_blank" rel="noopener noreferrer" title="${html(card.title || card.url)}">
		<span class="file-card-open"><span class="file-card-icon" aria-hidden="true"><i data-lucide="bookmark"></i></span><span class="file-card-copy"><span class="bookmark-card-name"><strong>${html(card.title || card.domain || card.url)}</strong><span class="bookmark-url">${html(card.url)}</span></span><span class="file-card-meta"><span class="file-card-size" title="${html(path)}">${html(path)}</span><time class="file-card-date"${date ? ` datetime="${date.toISOString()}"` : ''}>${date ? formatDate(date) : ''}</time></span></span></span>
	</a>`;
}

export function bookmarkPathMarkup(folder: BookmarkFolder): string {
	const path = folder.path;
	const rootLabel = locale === 'zh' ? '全部书签' : 'All bookmarks';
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
	return `<nav class="collection-path bookmark-path ${path.length ? '' : 'is-root'}" aria-label="${locale === 'zh' ? '当前书签路径' : 'Current bookmark path'}">${crumbs.join('')}</nav>`;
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

function applyBookmarkSearch(content: HTMLElement): void {
	const query = bookmarkSearchQuery.trim().toLocaleLowerCase();
	let visible = 0;
	content.querySelectorAll<HTMLElement>('[data-bookmark-search-value]').forEach((card) => {
		const matches = !query || (card.dataset.bookmarkSearchValue ?? '').includes(query);
		card.hidden = !matches;
		if (matches) visible += 1;
	});
	const empty = content.querySelector<HTMLElement>('[data-bookmark-search-empty]');
	if (empty) empty.hidden = visible > 0;
	content.querySelector('.bookmarks-grid')?.classList.toggle('empty', visible === 0);
}

export function paintBookmarkView(): void {
	const content = document.querySelector<HTMLDivElement>('#page-content');
	if (!content || pageFromPath() !== 'links') return;
	const root = bookmarkFolderTree();
	const folder = bookmarkFolderByKey(root, selectedBookmarkFolderKey) ?? root;
	if (folder === root) selectedBookmarkFolderKey = '';
	const cards = folder === root ? root.allLinks : folder.links;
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
	const refreshLabel = locale === 'zh' ? '刷新书签' : 'Refresh bookmarks';
	content.innerHTML = `<div class="links-layout">
		<div class="bookmarks-main"><div class="bookmark-topbar workspace-top-row collection-topbar"><div class="notes-inner-toolbar mobile-only-tools"><div class="bookmark-folder-select-wrap">${selectMarkup({ options: folderOptions, className: 'input bookmark-folder-select', attributes: { 'aria-label': locale === 'zh' ? '选择书签目录' : 'Choose bookmark folder' } })}</div></div>${bookmarkPathMarkup(folder)}${collectionViewToggleMarkup(bookmarkView, 'bookmark', locale === 'zh' ? '书签视图' : 'Bookmark view')}${collectionSearchMarkup('links', locale === 'zh' ? '搜索书签' : 'Search bookmarks', bookmarkSearchQuery)}</div>${bookmarkLoadError ? errorBannerMarkup(bookmarkLoadError) : ''}<div class="file-browser-body bookmark-browser-body" data-bookmark-view-mode="${bookmarkView}"><div class="file-grid bookmarks-grid ${cards.length ? '' : 'empty'}">${cards.map((card) => bookmarkCardMarkup(card)).join('')}${emptyStateMarkup(cards.length ? (locale === 'zh' ? '没有匹配的书签' : 'No matching bookmarks') : locale === 'zh' ? '暂无保存书签' : 'No saved bookmarks', { icon: 'bookmark', className: 'empty-state--fill', compact: true }).replace('class="empty-state', 'data-bookmark-search-empty class="empty-state')}</div></div></div>
	</div>`;
	const context = sidebarContext();
	if (context)
		context.innerHTML = workspaceSidebarMarkup({
			label: t('links'),
			ariaLabel: locale === 'zh' ? '书签目录' : 'Bookmark folders',
			tools: iconToolbarMarkup([
				{
					icon: 'refresh-cw',
					label: refreshLabel,
					attributes: { 'data-links-refresh': true, 'data-command-id': 'links.refresh' },
				},
			]),
			body: `<div class="note-tree-node note-folder-card ${folder === root ? 'active' : ''} expanded">${controlButtonMarkup({ content: `${treeLeadingMarkup('bookmark', true)}<span>${locale === 'zh' ? '全部书签' : 'All bookmarks'}</span>`, className: 'collection-tree-row', attributes: { 'data-bookmark-folder': '', 'data-bookmark-has-children': root.folders.length > 0, style: '--tree-depth:0' } })}${folderTree ? `<div class="notes-tree-children">${folderTree}</div>` : ''}</div>`,
		});
	refreshIcons();
	const folderSelect = content.querySelector<HTMLSelectElement>('.bookmark-folder-select');
	if (folderSelect) enhanceSelect(folderSelect, { className: 'bookmark-folder-custom-select' });
	bindCollectionSearch(content, (query) => {
		bookmarkSearchQuery = query;
		applyBookmarkSearch(content);
	});
	applyBookmarkSearch(content);
	content.querySelectorAll<HTMLButtonElement>('[data-bookmark-view]').forEach((button) => {
		button.addEventListener('click', () => {
			bookmarkView = button.dataset.bookmarkView === 'list' ? 'list' : 'grid';
			trySetLocalStorage('r2_bookmark_view', bookmarkView);
			content.querySelector<HTMLElement>('[data-bookmark-view-mode]')!.dataset.bookmarkViewMode = bookmarkView;
			content.querySelectorAll<HTMLButtonElement>('[data-bookmark-view]').forEach((toggle) => {
				const active = toggle.dataset.bookmarkView === bookmarkView;
				toggle.classList.toggle('active', active);
				toggle.setAttribute('aria-pressed', String(active));
			});
		});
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
	const refreshLinks = async () => {
		const buttons = [
			...content.querySelectorAll<HTMLButtonElement>('[data-links-refresh]'),
			...(context?.querySelectorAll<HTMLButtonElement>('[data-links-refresh]') ?? []),
		];
		await withControlsBusy(buttons, async () => {
			await pullBookmarks(true);
			paintBookmarkView();
		});
	};
	content
		.querySelectorAll('[data-links-refresh]')
		.forEach((node) => node.addEventListener('click', () => void refreshLinks()));
	context
		?.querySelectorAll('[data-links-refresh]')
		.forEach((node) => node.addEventListener('click', () => void refreshLinks()));
}

export async function renderLinks(forceSync = false): Promise<void> {
	if (pageFromPath() !== 'links') return;
	const requestId = ++linksRenderRequest;
	if (!document.querySelector('.links-layout')) shell('links');
	if (forceSync || !bookmarkHub) await pullBookmarks(true);
	if (requestId !== linksRenderRequest || pageFromPath() !== 'links') return;
	paintBookmarkView();
}

document.addEventListener('truespace:command:links-search', () => {
	document.querySelector<HTMLInputElement>('[data-links-search]')?.focus();
});
document.addEventListener('truespace:command:links-refresh', () => {
	document.querySelector<HTMLElement>('[data-links-refresh]')?.click();
});
