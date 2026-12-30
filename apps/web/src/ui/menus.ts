import { isDesktop } from '../platform/desktop';
import { showDesktopMenu } from '../platform/desktopMenus';
import { moveMenuFocus, visibleMenuItems } from './menuInteractions';
import { onDisconnect } from './lifecycle';
import { paintIcons } from './icons';
import './menuPresentation.css';

const stopPlacement = new WeakMap<HTMLElement, () => void>();
const deferredItems = new WeakMap<HTMLElement, () => void>();

/** Populate only the requested panel, before web focus or desktop menu extraction. */
export function deferMenuItems(panel: HTMLElement, populate: () => void): void {
	deferredItems.set(panel, populate);
}

function prepareMenu(menu: HTMLElement): HTMLElement | null {
	const panel = menu.querySelector<HTMLElement>('[data-menu-popover]');
	if (!panel) return null;
	const populate = deferredItems.get(panel);
	if (populate) {
		populate();
		paintIcons(panel);
		deferredItems.delete(panel);
	}
	return panel;
}

function dismiss(menu: HTMLElement): void {
	stopPlacement.get(menu)?.();
	menu.classList.remove('open');
	menu.querySelector<HTMLElement>('[data-menu-toggle]')?.setAttribute('aria-expanded', 'false');
}

/** Keep popovers in their original DOM for delegation, above scrolling cards and sidebars. */
function placeActionMenu(menu: HTMLElement, toggle: HTMLElement): void {
	const panel = menu.querySelector<HTMLElement>('[data-menu-popover]');
	if (!panel) return;
	let lifted = false;
	if (typeof panel.showPopover === 'function') {
		panel.setAttribute('popover', 'manual');
		try {
			panel.showPopover();
			lifted = true;
		} catch {
			panel.removeAttribute('popover');
		}
	}
	panel.classList.add('viewport-menu');
	const place = () => {
		const viewport = window.visualViewport;
		const style = getComputedStyle(document.documentElement);
		const inset = (side: string) => parseFloat(style.getPropertyValue(`--safe-area-${side}`)) || 0;
		const left = (viewport?.offsetLeft ?? 0) + inset('left') + 8;
		const top = (viewport?.offsetTop ?? 0) + inset('top') + 8;
		const right = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth) - inset('right') - 8;
		const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) - inset('bottom') - 8;
		const rect = toggle.getBoundingClientRect();
		const bounds = lifted ? null : menu.getBoundingClientRect();
		const limit = bottom - top;
		panel.style.maxHeight = `${Math.max(0, limit)}px`;
		const height = panel.offsetHeight;
		const below = rect.bottom + 5;
		const preferred = below + height > bottom && rect.top - top > bottom - rect.bottom ? rect.top - height - 5 : below;
		const x = Math.max(left, Math.min(rect.right - panel.offsetWidth, right - panel.offsetWidth));
		const y = Math.max(top, Math.min(preferred, bottom - height));
		panel.style.left = `${x - (bounds?.left ?? 0)}px`;
		panel.style.top = `${y - (bounds?.top ?? 0)}px`;
	};
	place();
	const onScroll = (event: Event) => {
		if (event.target instanceof Node && panel.contains(event.target)) return;
		const rect = toggle.getBoundingClientRect();
		const frame =
			event.target instanceof Element ? event.target.getBoundingClientRect() : { top: 0, bottom: innerHeight };
		if (rect.bottom <= frame.top || rect.top >= frame.bottom) dismiss(menu);
		else place();
	};
	const onFocus = (event: FocusEvent) => {
		if (event.target instanceof Node && !menu.contains(event.target)) dismiss(menu);
	};
	const stop = onDisconnect(menu, () => dismiss(menu));
	window.addEventListener('resize', place);
	window.visualViewport?.addEventListener('resize', place);
	window.addEventListener('scroll', onScroll, true);
	document.addEventListener('focusin', onFocus);
	stopPlacement.set(menu, () => {
		stopPlacement.delete(menu);
		stop();
		window.removeEventListener('resize', place);
		window.visualViewport?.removeEventListener('resize', place);
		window.removeEventListener('scroll', onScroll, true);
		document.removeEventListener('focusin', onFocus);
		if (lifted) {
			if (panel.isConnected && panel.matches(':popover-open')) panel.hidePopover();
			panel.removeAttribute('popover');
		}
		panel.classList.remove('viewport-menu');
		for (const key of ['left', 'top', 'max-height']) panel.style.removeProperty(key);
	});
}

export function closeActionMenus(except?: HTMLElement): void {
	document.querySelectorAll<HTMLElement>('[data-action-menu].open').forEach((menu) => {
		if (menu === except) return;
		dismiss(menu);
	});
}

const menuItems = (menu: HTMLElement) => visibleMenuItems(menu);

function openWebMenu(menu: HTMLElement, toggle: HTMLElement, keyboard: boolean): void {
	const opening = !menu.classList.contains('open');
	closeActionMenus(menu);
	if (!opening) {
		dismiss(menu);
		return;
	}
	menu.classList.add('open');
	toggle.setAttribute('aria-expanded', 'true');
	placeActionMenu(menu, toggle);
	if (keyboard) menuItems(menu)[0]?.focus({ preventScroll: true });
}

document.addEventListener('click', (event) => {
	const target = event.target instanceof Element ? event.target : null;
	const toggle = target?.closest<HTMLElement>('[data-menu-toggle]');
	if (toggle) {
		event.preventDefault();
		event.stopPropagation();
		const menu = toggle.closest<HTMLElement>('[data-action-menu]');
		if (!menu) return;
		const popover = prepareMenu(menu);
		const keyboard = event instanceof MouseEvent && event.detail === 0;
		if (isDesktop && popover) {
			closeActionMenus();
			void showDesktopMenu(popover, toggle).then((shown) => {
				if (!shown && menu.isConnected) openWebMenu(menu, toggle, keyboard);
			});
		} else openWebMenu(menu, toggle, keyboard);
		return;
	}
	closeActionMenus();
});

document.addEventListener('keydown', (event) => {
	const target = event.target instanceof Element ? event.target : null;
	const toggle = target?.closest<HTMLElement>('[data-menu-toggle]');
	if (toggle && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
		event.preventDefault();
		const parent = toggle.closest<HTMLElement>('[data-action-menu]');
		const popover = parent && prepareMenu(parent);
		if (isDesktop && popover) {
			closeActionMenus();
			void showDesktopMenu(popover, toggle, { focus: event.key === 'ArrowUp' ? 'last' : 'first' }).then((shown) => {
				if (!shown && parent?.isConnected) {
					openWebMenu(parent, toggle, true);
					moveMenuFocus(menuItems(parent), event.key === 'ArrowUp' ? 'End' : 'Home');
				}
			});
			return;
		}
		if (!parent?.classList.contains('open')) toggle.click();
		if (!isDesktop && parent) {
			const items = menuItems(parent);
			items[event.key === 'ArrowUp' ? items.length - 1 : 0]?.focus();
		}
		return;
	}
	const menu = target?.closest<HTMLElement>('[data-action-menu].open');
	if (event.key === 'Escape') {
		if (menu) event.preventDefault();
		const opener = menu?.querySelector<HTMLElement>('[data-menu-toggle]');
		closeActionMenus();
		opener?.focus();
		return;
	}
	if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
	const items = menuItems(menu);
	if (!items.length) return;
	event.preventDefault();
	moveMenuFocus(items, event.key);
});
