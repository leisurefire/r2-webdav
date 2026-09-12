import { locale } from '../i18n';
import { html, iconButtonMarkup } from './markup';

export type CollectionView = 'grid' | 'list';

export function collectionViewToggleMarkup(view: CollectionView, scope: 'file' | 'bookmark', label: string): string {
	return `<div class="collection-view-toggle" role="group" aria-label="${html(label)}">${(['grid', 'list'] as const)
		.map((value) =>
			iconButtonMarkup({
				icon: value === 'grid' ? 'layout-grid' : 'list',
				label:
					value === 'grid' ? (locale === 'zh' ? '卡片视图' : 'Card view') : locale === 'zh' ? '列表视图' : 'List view',
				className: view === value ? 'row-action active' : 'row-action',
				attributes: { [`data-${scope}-view`]: value, 'aria-pressed': view === value },
			}),
		)
		.join('')}</div>`;
}
