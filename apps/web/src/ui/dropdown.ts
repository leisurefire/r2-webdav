import { Check, ChevronDown, Search, createElement, type IconNode } from 'lucide';
import { locale } from '../i18n';
import { onDisconnect } from './lifecycle';
import { createButtonElement, createInputElement } from './elements';

export interface DropdownAction {
	id: string;
	label: string;
	icon: IconNode;
	danger?: boolean;
}

export interface CustomSelectOptions {
	className?: string;
	hideTrigger?: boolean;
	menuMinWidth?: number;
	/** Add a search field above long option lists. */
	searchable?: boolean;
	searchPlaceholder?: string;
	getAnchor?: () => HTMLElement | null;
	getOptionIcon?: (option: HTMLOptionElement) => IconNode | undefined;
	getOptionVisual?: (option: HTMLOptionElement) => HTMLElement | undefined;
	getActions?: (option: HTMLOptionElement) => DropdownAction[];
	onAction?: (action: DropdownAction, option: HTMLOptionElement) => void | Promise<void>;
}

export interface CustomSelectHandle {
	refresh: () => void;
	open: () => void;
	close: () => void;
	destroy: () => void;
}

let dropdownId = 0;

/** Enhance a native select while keeping it as the form and change-event value source. */
export function enhanceSelect(select: HTMLSelectElement, options: CustomSelectOptions = {}): CustomSelectHandle {
	const existing = (select as HTMLSelectElement & { __customSelect?: CustomSelectHandle }).__customSelect;
	if (existing) return existing;

	const id = `custom-select-${++dropdownId}`;
	const originalParent = select.parentNode;
	const originalNextSibling = select.nextSibling;
	const originalTabIndex = select.getAttribute('tabindex');
	const hadNativeClass = select.classList.contains('custom-select-native');
	const root = document.createElement('div');
	root.className = `custom-select ${options.className ?? ''}`.trim();
	const button = createButtonElement({ className: 'custom-select-trigger' });
	button.setAttribute('aria-haspopup', 'listbox');
	button.setAttribute('aria-expanded', 'false');
	button.setAttribute('aria-controls', id);
	const valueNode = document.createElement('span');
	valueNode.className = 'custom-select-value';
	const chevron = createElement(ChevronDown);
	chevron.classList.add('custom-select-chevron');
	button.append(valueNode, chevron);

	const menu = document.createElement('div');
	menu.id = id;
	menu.className = `ui-menu-popover custom-select-menu${options.className ? ` ${options.className}-menu` : ''}`;
	menu.setAttribute('role', 'listbox');
	menu.setAttribute('aria-label', select.getAttribute('aria-label') ?? '');
	menu.setAttribute('popover', 'manual');
	const menuSearch = options.searchable ? document.createElement('div') : null;
	const searchInput = options.searchable ? createInputElement({ className: 'custom-select-search-input' }) : null;
	const optionList = document.createElement('div');
	optionList.className = 'custom-select-options';
	if (menuSearch && searchInput) {
		menuSearch.className = 'custom-select-search';
		searchInput.type = 'search';
		searchInput.placeholder = options.searchPlaceholder ?? 'Search…';
		searchInput.setAttribute('aria-label', searchInput.placeholder);
		menuSearch.append(createElement(Search), searchInput);
		menu.append(menuSearch);
	}
	menu.append(optionList);
	// Prefer mounting inside a modal dialog so the menu stays interactive.
	// Outside a modal, body content is inert and pointer/hover/scroll all fail.
	const resolveHost = () => select.closest('dialog') ?? document.body;
	const ensureMounted = () => {
		const host = resolveHost();
		if (menu.parentElement !== host) host.append(menu);
	};
	ensureMounted();
	const supportsPopover = typeof menu.showPopover === 'function';
	if (!supportsPopover) menu.hidden = true;

	select.before(root);
	root.append(select, button);
	if (options.hideTrigger) button.hidden = true;
	select.classList.add('custom-select-native');
	select.tabIndex = -1;
	let open = false;
	let typeahead = '';
	let typeaheadTimer = 0;
	let focusFrame = 0;
	let destroyed = false;

	const selectedOption = () => select.selectedOptions[0] ?? select.options[0];
	const accessibleLabel = () => {
		const labelledByText = (select.getAttribute('aria-labelledby') ?? '')
			.split(/\s+/)
			.filter(Boolean)
			.map((labelId) => document.getElementById(labelId)?.textContent?.trim())
			.filter(Boolean)
			.join(' ');
		return (
			labelledByText ||
			select.getAttribute('aria-label')?.trim() ||
			[...(select.labels ?? [])]
				.map((label) => label.textContent?.trim())
				.filter(Boolean)
				.join(' ')
		);
	};
	const place = () => {
		const anchor = options.getAnchor?.() ?? button;
		const rect = anchor.getBoundingClientRect();
		const viewport = window.visualViewport;
		const rootStyle = getComputedStyle(document.documentElement);
		const inset = (property: string) => Number.parseFloat(rootStyle.getPropertyValue(property)) || 0;
		const viewportLeft = viewport?.offsetLeft ?? 0;
		const viewportTop = viewport?.offsetTop ?? 0;
		const viewportWidth = viewport?.width ?? window.innerWidth;
		const viewportHeight = viewport?.height ?? window.innerHeight;
		const leftEdge = viewportLeft + inset('--safe-area-left') + 8;
		const rightEdge = viewportLeft + viewportWidth - inset('--safe-area-right') - 8;
		const topEdge = viewportTop + inset('--safe-area-top') + 8;
		const bottomEdge = viewportTop + viewportHeight - inset('--safe-area-bottom') - 8;
		const availableWidth = Math.max(0, rightEdge - leftEdge);
		const width = Math.min(Math.max(rect.width, options.menuMinWidth ?? 180), availableWidth);
		menu.style.width = `${width}px`;
		menu.style.left = `${Math.max(leftEdge, Math.min(rect.left, rightEdge - width))}px`;
		const menuHeight = Math.min(menu.scrollHeight || 280, 320);
		const availableHeight = Math.max(0, bottomEdge - topEdge);
		const renderedHeight = Math.min(menuHeight, availableHeight);
		const below = bottomEdge - rect.bottom;
		const preferredTop = below >= Math.min(renderedHeight, 180) ? rect.bottom + 5 : rect.top - renderedHeight - 5;
		menu.style.maxHeight = `${availableHeight}px`;
		menu.style.top = `${Math.max(topEdge, Math.min(preferredTop, bottomEdge - renderedHeight))}px`;
		menu.style.bottom = 'auto';
	};
	const close = () => {
		window.clearTimeout(typeaheadTimer);
		typeahead = '';
		if (focusFrame) cancelAnimationFrame(focusFrame);
		focusFrame = 0;
		if (!open) return;
		open = false;
		menu.classList.remove('is-open');
		menu.dataset.open = 'false';
		if (supportsPopover) {
			try {
				menu.hidePopover();
			} catch {
				/* already closed */
			}
		} else {
			menu.hidden = true;
		}
		button.setAttribute('aria-expanded', 'false');
		root.classList.remove('open');
	};
	const visibleOptions = () =>
		[...menu.querySelectorAll<HTMLButtonElement>('.custom-select-option:not(:disabled)')].filter(
			(item) => !item.closest<HTMLElement>('.custom-select-row')?.hidden,
		);
	const focusOption = (offset: number) => {
		const rows = visibleOptions();
		if (!rows.length) return;
		const active =
			document.activeElement instanceof HTMLElement ? rows.indexOf(document.activeElement as HTMLButtonElement) : -1;
		rows[active < 0 ? (offset < 0 ? rows.length - 1 : 0) : (active + offset + rows.length) % rows.length].focus();
	};
	const choose = (value: string) => {
		if (select.value !== value) {
			select.value = value;
			select.dispatchEvent(new Event('input', { bubbles: true }));
			select.dispatchEvent(new Event('change', { bubbles: true }));
		}
		refresh();
		close();
		button.focus();
	};
	const refresh = () => {
		const current = selectedOption();
		const fieldLabel = accessibleLabel();
		const currentLabelText = current?.label ?? '';
		const currentLabel = document.createElement('span');
		currentLabel.textContent = currentLabelText;
		const currentVisual = current ? options.getOptionVisual?.(current) : undefined;
		valueNode.replaceChildren(...(currentVisual ? [currentVisual, currentLabel] : [currentLabel]));
		button.disabled = select.disabled;
		button.title = select.title;
		button.setAttribute('aria-label', fieldLabel ? `${fieldLabel}: ${currentLabelText}` : currentLabelText);
		menu.setAttribute('aria-label', fieldLabel || currentLabelText);
		optionList.replaceChildren();
		let previousGroup = '';
		for (const option of select.options) {
			const group = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : '';
			if (group && group !== previousGroup) {
				const heading = document.createElement('div');
				heading.className = 'custom-select-group-label';
				heading.textContent = group;
				heading.dataset.group = group.toLocaleLowerCase();
				optionList.append(heading);
			}
			previousGroup = group;
			const row = document.createElement('div');
			row.className = 'custom-select-row';
			row.dataset.group = group.toLocaleLowerCase();
			row.dataset.searchText = `${option.label} ${group}`.toLocaleLowerCase();
			const choice = createButtonElement({ className: 'custom-select-option' });
			choice.setAttribute('role', 'option');
			choice.setAttribute('aria-selected', String(option.selected));
			choice.disabled =
				option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled);
			choice.dataset.value = option.value;
			const check = createElement(Check);
			check.classList.add('custom-select-check');
			const label = document.createElement('span');
			label.textContent = option.label;
			choice.title = option.label;
			const optionIcon = options.getOptionIcon?.(option);
			if (optionIcon) choice.append(createElement(optionIcon));
			const optionVisual = options.getOptionVisual?.(option);
			if (optionVisual) choice.append(optionVisual);
			choice.append(label, check);
			choice.addEventListener('click', (event) => {
				event.preventDefault();
				event.stopPropagation();
				choose(option.value);
			});
			row.append(choice);
			for (const action of options.getActions?.(option) ?? []) {
				const actionButton = createButtonElement({
					className: `custom-select-action${action.danger ? ' danger' : ''}`,
				});
				actionButton.title = action.label;
				actionButton.setAttribute('aria-label', action.label);
				actionButton.append(createElement(action.icon));
				actionButton.addEventListener('click', (event) => {
					event.preventDefault();
					event.stopPropagation();
					close();
					void options.onAction?.(action, option);
				});
				row.append(actionButton);
			}
			optionList.append(row);
		}
		if (searchInput) {
			searchInput.value = '';
			applySearch();
		}
	};
	const applySearch = () => {
		if (!searchInput) return;
		const query = searchInput.value.trim().toLocaleLowerCase();
		let visible = 0;
		const rows = [...optionList.querySelectorAll<HTMLElement>('.custom-select-row')];
		for (const row of rows) {
			const matches = !query || (row.dataset.searchText ?? '').includes(query);
			row.hidden = !matches;
			if (matches) visible += 1;
		}
		optionList.querySelectorAll<HTMLElement>('.custom-select-group-label').forEach((heading) => {
			heading.hidden = !rows.some((row) => row.dataset.group === heading.dataset.group && !row.hidden);
		});
		let empty = optionList.querySelector<HTMLElement>('.custom-select-empty');
		if (!visible && query) {
			empty ??= document.createElement('div');
			empty.className = 'custom-select-empty';
			empty.textContent = locale === 'zh' ? '没有匹配项' : 'No matches';
			if (!empty.parentElement) optionList.append(empty);
		} else empty?.remove();
	};
	const show = () => {
		if (destroyed || !root.isConnected || open || select.disabled) return;
		ensureMounted();
		refresh();
		open = true;
		menu.classList.add('is-open');
		menu.dataset.open = 'true';
		if (supportsPopover) {
			try {
				menu.showPopover();
			} catch {
				/* fall back to in-dialog rendering */
				menu.hidden = false;
			}
		} else {
			menu.hidden = false;
		}
		button.setAttribute('aria-expanded', 'true');
		root.classList.add('open');
		place();
		focusFrame = requestAnimationFrame(() => {
			focusFrame = 0;
			if (!open || destroyed || !root.isConnected) return;
			// Focus may be ignored while a modal dialog traps focus; that's fine for pointer use.
			if (searchInput) {
				searchInput.focus({ preventScroll: true });
				return;
			}
			const rows = visibleOptions();
			const selected = rows.find((row) => row.getAttribute('aria-selected') === 'true') ?? rows[0];
			selected?.focus({ preventScroll: true });
		});
	};

	button.addEventListener('click', () => (open ? close() : show()));
	button.addEventListener('keydown', (event) => {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			show();
		}
	});
	menu.addEventListener('keydown', (event) => {
		if (event.key === 'Tab') {
			// Resume native tab order from the select, even when the menu is portalled.
			close();
			(options.hideTrigger ? options.getAnchor?.() : button)?.focus();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			close();
			button.focus();
		} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			focusOption(event.key === 'ArrowDown' ? 1 : -1);
		} else if (event.key === 'Home' || event.key === 'End') {
			event.preventDefault();
			const rows = visibleOptions();
			rows[event.key === 'Home' ? 0 : rows.length - 1]?.focus();
		} else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
			typeahead += event.key.toLocaleLowerCase();
			window.clearTimeout(typeaheadTimer);
			typeaheadTimer = window.setTimeout(() => (typeahead = ''), 500);
			const match = visibleOptions().find((item) => item.textContent?.trim().toLocaleLowerCase().startsWith(typeahead));
			match?.focus();
		}
	});
	searchInput?.addEventListener('input', applySearch);
	searchInput?.addEventListener('keydown', (event) => {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			focusOption(1);
		} else if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
	});
	// Keep wheel scrolling on the option list instead of the settings panel behind it.
	menu.addEventListener(
		'wheel',
		(event) => {
			if (!open) return;
			const canScroll = menu.scrollHeight > menu.clientHeight + 1;
			if (!canScroll) return;
			event.stopPropagation();
			const atTop = menu.scrollTop <= 0;
			const atBottom = menu.scrollTop + menu.clientHeight >= menu.scrollHeight - 1;
			if ((event.deltaY < 0 && atTop) || (event.deltaY > 0 && atBottom)) {
				event.preventDefault();
			}
		},
		{ passive: false },
	);
	const onSelectFocus = () => button.focus();
	select.addEventListener('change', refresh);
	select.addEventListener('focus', onSelectFocus);
	const onDocumentPointer = (event: Event) => {
		const target = event.target as Node | null;
		if (target && !root.contains(target) && !menu.contains(target)) close();
	};
	const onViewportChange = (event?: Event) => {
		if (!open) return;
		// Repositioning on the menu's own scroll prevents scrolling the option list.
		const target = event?.target;
		if (target instanceof Node && (target === menu || menu.contains(target))) return;
		place();
	};
	document.addEventListener('pointerdown', onDocumentPointer, true);
	window.addEventListener('resize', onViewportChange);
	window.addEventListener('scroll', onViewportChange, true);
	window.visualViewport?.addEventListener('resize', onViewportChange);
	window.visualViewport?.addEventListener('scroll', onViewportChange);
	let unregisterDisconnect = () => {};

	const handle: CustomSelectHandle = {
		refresh,
		open: show,
		close,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			unregisterDisconnect();
			close();
			document.removeEventListener('pointerdown', onDocumentPointer, true);
			window.removeEventListener('resize', onViewportChange);
			window.removeEventListener('scroll', onViewportChange, true);
			window.visualViewport?.removeEventListener('resize', onViewportChange);
			window.visualViewport?.removeEventListener('scroll', onViewportChange);
			window.clearTimeout(typeaheadTimer);
			select.removeEventListener('change', refresh);
			select.removeEventListener('focus', onSelectFocus);
			menu.remove();
			if (!hadNativeClass) select.classList.remove('custom-select-native');
			if (originalTabIndex === null) select.removeAttribute('tabindex');
			else select.setAttribute('tabindex', originalTabIndex);
			if (root.parentNode) {
				root.before(select);
				root.remove();
			} else select.remove();
			if (originalParent && select.parentNode === originalParent && originalNextSibling?.parentNode === originalParent)
				originalParent.insertBefore(select, originalNextSibling);
			delete (select as HTMLSelectElement & { __customSelect?: CustomSelectHandle }).__customSelect;
		},
	};
	unregisterDisconnect = onDisconnect(root, handle.destroy);
	(select as HTMLSelectElement & { __customSelect?: CustomSelectHandle }).__customSelect = handle;
	refresh();
	return handle;
}
