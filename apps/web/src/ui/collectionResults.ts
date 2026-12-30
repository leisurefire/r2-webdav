import { formatNumber } from '../i18n/format';
import { workspaceText } from '../i18n/workspace';
import { bindCollectionSearch } from './collectionSearch';
import { bindPagination, listPage, paginationMarkup } from './pagination';
import { paintIcons } from './icons';
import { buttonMarkup, emptyStateMarkup, html } from './markup';

interface CollectionResults<T> {
	scope: 'files' | 'links';
	items: readonly T[];
	query: string;
	location: object;
	index: number;
	columns: string[];
	searchText: (item: T) => string;
	card: (item: T) => string;
	noMatches: string;
	empty: { message: string; icon: string; description?: string; action?: string };
	onChange: (query: string, index: number) => void;
	onRender?: (grid: HTMLElement, visible: readonly T[]) => void;
}

/** Keep the toolbar and input mounted while paging over the full filtered collection. */
export function bindCollectionResults<T>(root: HTMLElement, options: CollectionResults<T>) {
	const browser = root.querySelector<HTMLElement>('.file-browser-body')!;
	const links = options.scope === 'links';
	browser.innerHTML = `<div class="file-list-heading" aria-hidden="true">${options.columns.map((column) => `<span>${html(column)}</span>`).join('')}</div>
		<div class="file-grid${links ? ' bookmarks-grid' : ''}"></div>
		<div class="collection-empty${links ? '' : ' file-empty'}" ${links ? 'data-bookmark-search-empty' : ''} hidden></div>`;
	const grid = browser.querySelector<HTMLElement>('.file-grid')!;
	const heading = browser.querySelector<HTMLElement>('.file-list-heading')!;
	const empty = browser.querySelector<HTMLElement>('.collection-empty')!;
	const footer = root.querySelector<HTMLElement>('.collection-footer')!;
	const status = root.querySelector<HTMLElement>('.collection-count')!;
	const input = root.querySelector<HTMLInputElement>('.collection-search input')!;
	let { items, query, index } = options;
	let previous: readonly T[] = [];
	let searchable: string[] | undefined;
	let matches = items;

	function filter(): void {
		const term = query.trim().toLocaleLowerCase();
		if (!term) {
			matches = items;
			return;
		}
		searchable ??= items.map((item) => options.searchText(item).toLocaleLowerCase());
		matches = items.filter((_item, i) => searchable![i].includes(term));
	}

	function render(): void {
		const page = listPage(matches.length, index);
		index = page.index;
		options.onChange(query, index);
		const visible = matches.slice(page.start, page.end);
		const count = formatNumber(matches.length);
		status.textContent = query.trim()
			? matches.length === 1
				? workspaceText('oneMatch')
				: workspaceText('matches', { count })
			: matches.length === 1
				? workspaceText('oneItem')
				: workspaceText('items', { count });
		heading.hidden = !visible.length;
		empty.hidden = !!visible.length;
		grid.classList.toggle('empty', !visible.length);
		if (!visible.length) {
			const { message, icon, description, action } = options.empty;
			empty.innerHTML = query.trim()
				? emptyStateMarkup(options.noMatches, { icon: 'search' }) +
					buttonMarkup({ label: workspaceText('clearSearch'), attributes: { 'data-clear-search': true } })
				: emptyStateMarkup(message, { icon, description }) + (action ?? '');
			empty.querySelector('[data-clear-search]')?.addEventListener('click', () => {
				input.value = '';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.focus();
			});
			paintIcons(empty);
		}
		// Common prefixes often leave the entire first page unchanged.
		if (previous.length !== visible.length || visible.some((item, i) => item !== previous[i])) {
			grid.innerHTML = visible.map(options.card).join('');
			paintIcons(grid);
			options.onRender?.(grid, visible);
			previous = visible;
		}
		footer.innerHTML = paginationMarkup(options.scope, page);
		bindPagination(footer, (_key, next) => {
			index = next;
			render();
			browser.scrollTo?.(0, 0);
		});
	}
	function update(next: readonly T[], value: string): void {
		if (next !== items) searchable = undefined;
		items = next;
		query = value;
		index = 0;
		filter();
		render();
		browser.scrollTo?.(0, 0);
	}
	bindCollectionSearch(root, options.location, (value) => update(items, value));
	filter();
	render();
	return { reorder: (next: readonly T[]) => update(next, query) };
}
