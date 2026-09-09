import type { FileEntry } from '@r2-webdav/shared-types';
import { locale } from '../i18n';
import { actionMenuMarkup, iconButtonMarkup, menuItemMarkup } from '../ui/markup';
import { tryGetLocalStorage, trySetLocalStorage } from '../utils/storage';

export const fileSortValues = [
	'name-asc',
	'name-desc',
	'modified-desc',
	'modified-asc',
	'size-desc',
	'size-asc',
] as const;
export type FileSort = (typeof fileSortValues)[number];
export type FileView = 'grid' | 'list';

export function fileViewPreferences(): { view: FileView; sort: FileSort } {
	const sort = tryGetLocalStorage('r2_file_sort') as FileSort;
	return {
		view: tryGetLocalStorage('r2_file_view') === 'list' ? 'list' : 'grid',
		sort: fileSortValues.includes(sort) ? sort : 'name-asc',
	};
}

export function saveFileViewPreferences(preferences: { view: FileView; sort: FileSort }): void {
	trySetLocalStorage('r2_file_view', preferences.view);
	trySetLocalStorage('r2_file_sort', preferences.sort);
}

export function sortedFileEntries(entries: FileEntry[], sort: FileSort): FileEntry[] {
	const collator = new Intl.Collator(locale === 'zh' ? 'zh-CN' : 'en', { numeric: true, sensitivity: 'base' });
	const dates = new Map<string, number>();
	const timestamp = (value: string) => {
		if (!dates.has(value)) dates.set(value, Date.parse(value) || 0);
		return dates.get(value)!;
	};
	return [...entries].sort((left, right) => {
		const foldersFirst = Number(right.type === 'directory') - Number(left.type === 'directory');
		if (foldersFirst) return foldersFirst;
		const byName = collator.compare(left.name, right.name) || left.path.localeCompare(right.path);
		switch (sort) {
			case 'name-desc':
				return -byName;
			case 'modified-desc':
				return timestamp(right.modifiedAt) - timestamp(left.modifiedAt) || byName;
			case 'modified-asc':
				return timestamp(left.modifiedAt) - timestamp(right.modifiedAt) || byName;
			case 'size-desc':
				return (left.type === 'file' ? right.size - left.size : 0) || byName;
			case 'size-asc':
				return (left.type === 'file' ? left.size - right.size : 0) || byName;
			default:
				return byName;
		}
	});
}

export function fileViewToolsMarkup(view: FileView, sort: FileSort): string {
	const labels: Record<FileSort, string> =
		locale === 'zh'
			? {
					'name-asc': '文件名 A-Z',
					'name-desc': '文件名 Z-A',
					'modified-desc': '修改时间：新到旧',
					'modified-asc': '修改时间：旧到新',
					'size-desc': '文件大小：大到小',
					'size-asc': '文件大小：小到大',
				}
			: {
					'name-asc': 'Name A-Z',
					'name-desc': 'Name Z-A',
					'modified-desc': 'Modified: newest',
					'modified-asc': 'Modified: oldest',
					'size-desc': 'Size: largest',
					'size-asc': 'Size: smallest',
				};
	const views = (['grid', 'list'] as const).map((value) =>
		iconButtonMarkup({
			icon: value === 'grid' ? 'layout-grid' : 'list',
			label:
				value === 'grid' ? (locale === 'zh' ? '图标视图' : 'Icon view') : locale === 'zh' ? '列表视图' : 'List view',
			className: view === value ? 'row-action active' : 'row-action',
			attributes: { 'data-file-view': value, 'aria-pressed': view === value },
		}),
	);
	const sortMenu = actionMenuMarkup({
		icon: 'sort-asc',
		label: `${locale === 'zh' ? '排序方式' : 'Sort files'} · ${labels[sort]}`,
		className: 'file-sort-menu',
		items: fileSortValues
			.map((value) =>
				menuItemMarkup({
					label: labels[value],
					className: sort === value ? 'selected' : undefined,
					trailingIcon: sort === value ? 'check' : undefined,
					attributes: { 'data-file-sort': value, role: 'menuitemradio', 'aria-checked': sort === value },
				}),
			)
			.join(''),
	});
	return `<div class="file-view-tools"><div class="file-view-toggle" role="group" aria-label="${locale === 'zh' ? '文件视图' : 'File view'}">${views.join('')}</div>${sortMenu}</div>`;
}
