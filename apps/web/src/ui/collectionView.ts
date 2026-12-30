import { workspaceText } from '../i18n/workspace';
import { actionMenuMarkup, html, iconButtonMarkup, iconMarkup, menuItemMarkup } from './markup';
import { closeActionMenus } from './menus';
import { paintIcons } from './icons';

export type CollectionView = 'grid' | 'list';

export function collectionViewToggleMarkup(view: CollectionView, scope: 'file' | 'bookmark', label: string): string {
	return `<div class="collection-view-toggle" role="group" aria-label="${html(label)}">${(['grid', 'list'] as const)
		.map((value) =>
			iconButtonMarkup({
				icon: value === 'grid' ? 'layout-grid' : 'list',
				label: value === 'grid' ? workspaceText('cardView') : workspaceText('listView'),
				className: view === value ? 'row-action active' : 'row-action',
				attributes: { [`data-${scope}-view`]: value, 'aria-pressed': view === value },
			}),
		)
		.join('')}</div>`;
}

interface CollectionTools<Sort extends string> {
	scope: 'file' | 'bookmark';
	view: CollectionView;
	viewLabel: string;
	sort: Sort;
	sortLabel: string;
	values: readonly Sort[];
	labels: Record<Sort, string>;
}

function sortTitle<Sort extends string>(tools: CollectionTools<Sort>): string {
	return `${tools.sortLabel} · ${tools.labels[tools.sort]}`;
}

export function collectionToolsMarkup<Sort extends string>(tools: CollectionTools<Sort>): string {
	const { scope, view, viewLabel, sort, values, labels } = tools;
	const menu = actionMenuMarkup({
		icon: 'sort-asc',
		label: sortTitle(tools),
		className: `${scope}-sort-menu`,
		items: values
			.map((value) =>
				menuItemMarkup({
					label: labels[value],
					className: sort === value ? 'selected' : undefined,
					trailingIcon: sort === value ? 'check' : undefined,
					attributes: { [`data-${scope}-sort`]: value, role: 'menuitemradio', 'aria-checked': sort === value },
				}),
			)
			.join(''),
	});
	return `<div class="collection-view-tools ${scope}-view-tools">${collectionViewToggleMarkup(view, scope, viewLabel)}${menu}</div>`;
}

export function bindCollectionTools<Sort extends string>(
	root: HTMLElement,
	tools: CollectionTools<Sort>,
	change: (view: CollectionView, sort: Sort) => void,
): void {
	const { scope } = tools;
	const group = root.querySelector<HTMLElement>('.collection-view-tools')!;
	const views = group.querySelectorAll<HTMLButtonElement>(`[data-${scope}-view]`);
	for (const button of views)
		button.addEventListener('click', () => {
			const view = button.getAttribute(`data-${scope}-view`) === 'list' ? 'list' : 'grid';
			root.querySelector(`[data-${scope}-view-mode]`)!.setAttribute(`data-${scope}-view-mode`, view);
			for (const item of views) {
				item.classList.toggle('active', item === button);
				item.setAttribute('aria-pressed', String(item === button));
			}
			tools.view = view;
			change(view, tools.sort);
		});
	const sorts = group.querySelectorAll<HTMLButtonElement>(`[data-${scope}-sort]`);
	const trigger = group.querySelector<HTMLButtonElement>('[data-menu-toggle]')!;
	for (const button of sorts)
		button.addEventListener('click', () => {
			const sort = button.getAttribute(`data-${scope}-sort`) as Sort;
			if (!tools.values.includes(sort)) return;
			tools.sort = sort;
			closeActionMenus();
			for (const item of sorts) {
				item.classList.toggle('selected', item === button);
				item.setAttribute('aria-checked', String(item === button));
				item.querySelector('[data-lucide="check"]')?.remove();
			}
			button.insertAdjacentHTML('beforeend', iconMarkup('check'));
			trigger.title = sortTitle(tools);
			trigger.setAttribute('aria-label', trigger.title);
			paintIcons(group);
			change(tools.view, sort);
			trigger.focus();
		});
}
