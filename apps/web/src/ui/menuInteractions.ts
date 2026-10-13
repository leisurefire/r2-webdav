export const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

export function menuItemEnabled(item: HTMLElement): boolean {
	return !item.matches(':disabled') && item.getAttribute('aria-disabled') !== 'true' && !item.closest('[inert]');
}

/** Ignore the menu container's closed state while its presentation lives in another window. */
export function menuItemHidden(item: HTMLElement, container?: HTMLElement): boolean {
	for (let node: HTMLElement | null = item; node && node !== container; node = node.parentElement) {
		if (node.hidden || node.getAttribute('aria-hidden') === 'true') return true;
		const style = getComputedStyle(node);
		if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
	}
	return false;
}

export function visibleMenuItems(container: HTMLElement, selector = MENU_ITEM_SELECTOR): HTMLElement[] {
	return [...container.querySelectorAll<HTMLElement>(selector)].filter(
		(item) => menuItemEnabled(item) && !menuItemHidden(item, container),
	);
}

export function moveMenuFocus(
	items: HTMLElement[],
	key: string,
	currentItem = document.activeElement as HTMLElement | null,
): void {
	if (!items.length) return;
	const current = currentItem ? items.indexOf(currentItem) : -1;
	const index =
		key === 'Home'
			? 0
			: key === 'End'
				? items.length - 1
				: current < 0
					? key === 'ArrowUp'
						? items.length - 1
						: 0
					: (current + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
	items[index].focus({ preventScroll: true });
	items[index].scrollIntoView?.({ block: 'nearest' });
}

/** The same option rows, groups and no-result state are used inside and outside the webview. */
export function filterSelectMenu(menu: HTMLElement, query: string, emptyLabel: string): void {
	const list = menu.querySelector<HTMLElement>('.custom-select-options');
	if (!list) return;
	const needle = query.trim().toLocaleLowerCase();
	const rows = [...list.querySelectorAll<HTMLElement>('.custom-select-row')];
	for (const row of rows)
		row.hidden =
			Boolean(needle) && !(row.dataset.searchText ?? row.textContent ?? '').toLocaleLowerCase().includes(needle);
	list.querySelectorAll<HTMLElement>('.custom-select-group-label').forEach((heading) => {
		heading.hidden = !rows.some((row) => row.dataset.group === heading.dataset.group && !row.hidden);
	});
	let empty = list.querySelector<HTMLElement>('.custom-select-empty');
	if (needle && !rows.some((row) => !row.hidden)) {
		empty ??= document.createElement('div');
		empty.className = 'custom-select-empty';
		empty.setAttribute('role', 'status');
		empty.textContent = emptyLabel;
		if (!empty.parentElement) list.append(empty);
	} else empty?.remove();
}

export function installMenuInteractions(
	menu: HTMLElement,
	options: {
		itemSelector?: string;
		searchInput?: HTMLInputElement | null;
		onEscape: (event: KeyboardEvent) => void;
		onTab: (event: KeyboardEvent) => void;
	},
): () => void {
	let typeahead = '';
	let timer = 0;
	const items = () => visibleMenuItems(menu, options.itemSelector);
	const keydown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			options.onEscape(event);
			return;
		}
		if (event.key === 'Tab') {
			options.onTab(event);
			return;
		}
		const inSearch = event.target === options.searchInput;
		const target = event.target instanceof HTMLElement ? event.target : null;
		if (inSearch && !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
			event.stopPropagation();
			return;
		}
		if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
			event.preventDefault();
			event.stopPropagation();
			const choices = items();
			const search = options.searchInput;
			const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
			const navigation =
				vertical && search && menuItemEnabled(search) && !menuItemHidden(search, menu) ? [search, ...choices] : choices;
			// A row's auxiliary action shares its option's place in vertical navigation.
			const rowOption = target?.closest('.custom-select-row')?.querySelector<HTMLElement>('.custom-select-option');
			moveMenuFocus(navigation, event.key, rowOption ?? target);
			return;
		}
		if (['ArrowLeft', 'ArrowRight'].includes(event.key) && target?.closest('.custom-select-row')) {
			const row = target.closest<HTMLElement>('.custom-select-row')!;
			const controls = visibleMenuItems(row, '.custom-select-option, .custom-select-action');
			const index = controls.indexOf(target);
			controls[index + (event.key === 'ArrowRight' ? 1 : -1)]?.focus();
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (event.key === 'Enter' || event.key === ' ') {
			const action = inSearch ? items()[0] : target;
			if (
				action?.matches(
					'button, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]',
				) &&
				menuItemEnabled(action)
			) {
				event.preventDefault();
				event.stopPropagation();
				action.click();
			}
			return;
		}
		if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
			typeahead += event.key.toLocaleLowerCase();
			window.clearTimeout(timer);
			timer = window.setTimeout(() => (typeahead = ''), 600);
			const match = items().find((item) =>
				(item.getAttribute('aria-label') || item.textContent || '').trim().toLocaleLowerCase().startsWith(typeahead),
			);
			if (match) {
				event.preventDefault();
				match.focus({ preventScroll: true });
				match.scrollIntoView?.({ block: 'nearest' });
			}
		}
	};
	menu.addEventListener('keydown', keydown);
	return () => {
		menu.removeEventListener('keydown', keydown);
		window.clearTimeout(timer);
	};
}

export function focusAdjacentControl(anchor: HTMLElement, backward = false): void {
	const controls = [
		...document.querySelectorAll<HTMLElement>(
			'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
		),
	].filter((item) => item.tabIndex >= 0 && menuItemEnabled(item) && !menuItemHidden(item));
	const index = controls.indexOf(anchor);
	if (index >= 0) (controls[index + (backward ? -1 : 1)] ?? anchor).focus({ preventScroll: true });
	else anchor.focus({ preventScroll: true });
}
