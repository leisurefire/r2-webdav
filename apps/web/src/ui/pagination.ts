import { formatNumber } from '../i18n/format';
import { workspaceText } from '../i18n/workspace';
import { controlButtonMarkup, html } from './markup';

export const LIST_PAGE_SIZE = 100;

export function listPage(total: number, requested = 0, size = LIST_PAGE_SIZE) {
	const pages = Math.max(1, Math.ceil(total / size));
	const index = Math.max(0, Math.min(pages - 1, Math.trunc(requested) || 0));
	return { index, pages, start: index * size, end: Math.min(total, (index + 1) * size), total };
}

export function paginationMarkup(key: string, page: ReturnType<typeof listPage>): string {
	if (page.pages <= 1) return '';
	const label = workspaceText('pagination');
	const button = (index: number, label: string, disabled: boolean) =>
		controlButtonMarkup({
			content: html(label),
			className: 'button',
			attributes: { 'data-page-key': key, 'data-page-index': index, disabled },
		});
	return `<nav class="list-pagination" aria-label="${label}">${button(page.index - 1, workspaceText('previous'), page.index === 0)}<span role="status">${formatNumber(page.start + 1)}–${formatNumber(page.end)} / ${formatNumber(page.total)}</span>${button(page.index + 1, workspaceText('next'), page.index + 1 === page.pages)}</nav>`;
}

export function bindPagination(root: HTMLElement, change: (key: string, index: number) => void): void {
	root.querySelectorAll<HTMLButtonElement>('[data-page-key]').forEach((button) => {
		button.addEventListener('click', () => {
			const key = button.dataset.pageKey!;
			const parent = root.parentElement;
			change(key, Number(button.dataset.pageIndex));
			// Rendering replaces the controls. Keep keyboard focus within this paginator.
			const controls = [
				...(root.isConnected ? root : (parent ?? root)).querySelectorAll<HTMLButtonElement>('[data-page-key]'),
			].filter((item) => item.dataset.pageKey === key && !item.disabled);
			(controls.find((item) => item.textContent === button.textContent) ?? controls[0])?.focus({ preventScroll: true });
		});
	});
}
