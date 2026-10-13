import { isDesktop } from '../platform/desktop';
import { showDesktopMenu } from '../platform/desktopMenus';
import { moveMenuFocus, visibleMenuItems } from './menuInteractions';
import './menuPresentation.css';

export function closeActionMenus(except?: HTMLElement): void {
	document.querySelectorAll<HTMLElement>('[data-action-menu].open').forEach((menu) => {
		if (menu === except) return;
		menu.classList.remove('open');
		menu.querySelector<HTMLElement>('[data-menu-toggle]')?.setAttribute('aria-expanded', 'false');
	});
}

const menuItems = (menu: HTMLElement) => visibleMenuItems(menu);

function openWebMenu(menu: HTMLElement, toggle: HTMLElement, keyboard: boolean): void {
	const opening = !menu.classList.contains('open');
	closeActionMenus(menu);
	menu.classList.toggle('open', opening);
	toggle.setAttribute('aria-expanded', String(opening));
	if (opening && keyboard) menuItems(menu)[0]?.focus();
}

document.addEventListener('click', (event) => {
	const target = event.target instanceof Element ? event.target : null;
	const toggle = target?.closest<HTMLElement>('[data-menu-toggle]');
	if (toggle) {
		event.preventDefault();
		event.stopPropagation();
		const menu = toggle.closest<HTMLElement>('[data-action-menu]');
		if (!menu) return;
		const popover = menu.querySelector<HTMLElement>('[data-menu-popover]');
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
		const popover = parent?.querySelector<HTMLElement>('[data-menu-popover]');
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
