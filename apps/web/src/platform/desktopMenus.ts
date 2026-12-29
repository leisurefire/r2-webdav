import { workspaceText } from '../i18n/workspace';
import { desktopInvoke, isDesktop } from './desktop';
import { locale } from '../i18n';
import { onDisconnect } from '../ui/lifecycle';
import { MENU_ITEM_SELECTOR, focusAdjacentControl, menuItemEnabled, menuItemHidden } from '../ui/menuInteractions';
import { menuMarkupString } from './desktopMenuMarkup';
import type { DesktopMenuResult, MenuPopupRequest } from './desktopPopupTypes';

export { MENU_ITEM_SELECTOR } from '../ui/menuInteractions';

const ACTION_SELECTOR = `${MENU_ITEM_SELECTOR}, [role="option"], [data-native-menu-action]`;
const MAX_MENU_BYTES = 512 * 1024;
let generation = 0;
const clientPrefix = crypto.randomUUID();
let active: { toggle: HTMLElement; container: HTMLElement; cancel(): void } | undefined;

function captureMenu(container: HTMLElement): { markup: string; actions: Map<number, HTMLElement> } {
	const clone = container.cloneNode(true) as HTMLElement;
	const sources = [container, ...container.querySelectorAll<HTMLElement>('*')];
	const copies = [clone, ...clone.querySelectorAll<HTMLElement>('*')];
	const actions = new Map<number, HTMLElement>();
	for (let index = 1; index < sources.length; index++) {
		const source = sources[index];
		const copy = copies[index];
		// Keep aria-hidden decorative SVGs; only actionable elements use the ARIA visibility contract.
		const style = getComputedStyle(source);
		if (source.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
			copy.remove();
			continue;
		}
		if (source instanceof HTMLInputElement) copy.setAttribute('value', source.value);
		if (!source.matches(ACTION_SELECTOR) || menuItemHidden(source, container)) continue;
		const id = actions.size + 1;
		actions.set(id, source);
		copy.dataset.popupAction = String(id);
		copy.tabIndex = -1;
		if (!menuItemEnabled(source)) {
			copy.setAttribute('aria-disabled', 'true');
			if (copy instanceof HTMLButtonElement) copy.disabled = true;
		}
	}
	clone.hidden = false;
	clone.removeAttribute('popover');
	clone.removeAttribute('style');
	clone.classList.add('desktop-popup-menu');
	if (container.classList.contains('custom-select-menu')) clone.classList.add('is-open');
	return { markup: menuMarkupString(clone), actions };
}

export function cancelDesktopMenu(container?: HTMLElement): void {
	if (!active || (container && active.container !== container)) return;
	active.cancel();
}

/** Present the same DOM and CSS in a companion webview; business handlers remain in the owner. */
export async function showDesktopMenu(
	container: HTMLElement,
	toggle: HTMLElement,
	options: {
		focus?: MenuPopupRequest['focus'];
		minWidth?: number;
	} = {},
): Promise<boolean> {
	if (!isDesktop) return false;
	active?.cancel();
	const request = ++generation;
	const clientToken = `${clientPrefix}:${request}`;
	let cancelled = false;
	let sent = false;
	let actions = new Map<number, HTMLElement>();
	let stopDisconnect = () => {};
	const cancel = () => {
		if (cancelled) return;
		cancelled = true;
		actions.clear();
		toggle.setAttribute('aria-expanded', 'false');
		if (sent) void desktopInvoke('desktop_popup_cancel', { clientToken }).catch(console.error);
	};
	active = { container, toggle, cancel };
	toggle.setAttribute('aria-expanded', 'true');
	const onNavigation = () => cancel();
	try {
		if (!container.isConnected || !toggle.isConnected) return true;
		const snapshot = captureMenu(container);
		actions = snapshot.actions;
		if (!actions.size) return true;
		if (actions.size > 2048 || new TextEncoder().encode(snapshot.markup).length > MAX_MENU_BYTES) return false;
		stopDisconnect = onDisconnect(container, cancel);
		window.addEventListener('pagehide', onNavigation);
		window.addEventListener('popstate', onNavigation);
		const rect = toggle.getBoundingClientRect();
		const select = container.classList.contains('custom-select-menu');
		const minimum = Math.max(
			options.minWidth ?? 0,
			Number.parseFloat(getComputedStyle(container).minWidth) || 0,
			select ? Math.max(180, rect.width) : 220,
		);
		const label =
			container.getAttribute('aria-label') ||
			toggle.getAttribute('aria-label') ||
			toggle.title ||
			workspaceText('menu');
		const focusBefore = document.activeElement;
		sent = true;
		const result = await desktopInvoke<DesktopMenuResult | null>('desktop_popup_menu', {
			clientToken,
			markup: snapshot.markup,
			label,
			minWidth: Math.min(620, minimum),
			focus:
				options.focus ?? (container.querySelector('input[type="search"]') ? 'search' : select ? 'selected' : 'first'),
			actionIds: [...actions.keys()],
			anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
			locale,
		});
		if (cancelled || request !== generation || !container.isConnected || !toggle.isConnected || result === null)
			return true;
		// Selection may refresh/destroy its source dropdown. The native request has already settled.
		active = undefined;
		const focused = document.activeElement;
		const restore =
			menuItemEnabled(toggle) && (focused === focusBefore || focused === document.body || container.contains(focused));
		if (restore) {
			if (result.reason === 'tab') focusAdjacentControl(toggle, result.backward);
			else toggle.focus({ preventScroll: true });
		}
		if (result.reason === 'action' && result.actionId !== null) {
			const action = actions.get(result.actionId);
			if (
				action?.isConnected &&
				container.contains(action) &&
				menuItemEnabled(toggle) &&
				menuItemEnabled(action) &&
				!menuItemHidden(action, container)
			)
				action.click();
		}
		return true;
	} catch (error) {
		if (!cancelled) console.error('Menu window could not open', error);
		return cancelled || request !== generation || !container.isConnected;
	} finally {
		stopDisconnect();
		window.removeEventListener('pagehide', onNavigation);
		window.removeEventListener('popstate', onNavigation);
		actions.clear();
		if (request === generation) {
			toggle.setAttribute('aria-expanded', 'false');
			active = undefined;
		}
	}
}
