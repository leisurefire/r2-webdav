import { workspaceText } from '../i18n/workspace';
import { html, iconButtonMarkup } from './markup';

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
