import { popupMessages } from '../i18n/popup';
import type { DesktopMenuResult, MenuPopupRequest } from './desktopPopupTypes';
import { sanitizeMenuMarkup } from './desktopMenuMarkup';
import {
	filterSelectMenu,
	installMenuInteractions,
	menuItemEnabled,
	menuItemHidden,
	visibleMenuItems,
} from '../ui/menuInteractions';
import '../ui/menuPresentation.css';

export function mountPopupMenu(
	host: HTMLElement,
	request: MenuPopupRequest,
	finish: (result: DesktopMenuResult | null) => void,
): { focus(): void; dispose(): void } {
	host.replaceChildren(sanitizeMenuMarkup(request.markup));
	const menu = host.firstElementChild instanceof HTMLElement ? host.firstElementChild : document.createElement('div');
	if (!menu.parentElement) host.append(menu);
	menu.classList.add('desktop-popup-menu');
	menu.hidden = false;
	menu.setAttribute('aria-label', request.label);
	menu.tabIndex = -1;
	const select = menu.classList.contains('custom-select-menu');
	if (select) menu.classList.add('is-open');
	menu.setAttribute('role', select ? 'listbox' : 'menu');
	const search = menu.querySelector<HTMLInputElement>('.custom-select-search-input');
	const selector = select ? '.custom-select-option[data-popup-action]' : '[data-popup-action]';
	let disposed = false;
	let finished = false;
	const complete = (result: DesktopMenuResult) => {
		if (disposed || finished) return;
		finished = true;
		finish(result);
	};
	const click = (event: MouseEvent) => {
		const item = (event.target instanceof Element ? event.target : null)?.closest<HTMLElement>('[data-popup-action]');
		if (!item || !menu.contains(item) || !menuItemEnabled(item) || menuItemHidden(item, menu)) return;
		event.preventDefault();
		complete({ reason: 'action', actionId: Number(item.dataset.popupAction) });
	};
	const searchChanged = () => filterSelectMenu(menu, search?.value ?? '', popupMessages(request.locale)('noMatches'));
	search?.addEventListener('input', searchChanged);
	menu.addEventListener('click', click);
	const stopKeys = installMenuInteractions(menu, {
		itemSelector: selector,
		searchInput: search,
		onEscape: () => complete({ reason: 'dismiss', actionId: null }),
		onTab: (event) => {
			event.preventDefault();
			complete({ reason: 'tab', actionId: null, backward: event.shiftKey });
		},
	});
	return {
		focus() {
			if (disposed) return;
			const items = visibleMenuItems(menu, selector);
			const initial =
				request.focus === 'search' && search
					? search
					: request.focus === 'last'
						? items.at(-1)
						: request.focus === 'selected'
							? (items.find(
									(item) =>
										item.getAttribute('aria-selected') === 'true' || item.getAttribute('aria-checked') === 'true',
								) ?? items[0])
							: items[0];
			(initial ?? menu).focus({ preventScroll: true });
			initial?.scrollIntoView?.({ block: 'nearest' });
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			stopKeys();
			menu.removeEventListener('click', click);
			search?.removeEventListener('input', searchChanged);
			host.replaceChildren();
		},
	};
}
