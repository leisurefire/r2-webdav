import type { DesktopPopupRequest, DesktopPopupResult } from './desktopPopupTypes';

export interface PopupMount {
	focus(): void;
	dispose(): void;
}

export interface PopupWindowBridge {
	ready(requestId: string, width: number, height: number): Promise<void>;
	resolve(requestId: string, result: DesktopPopupResult): Promise<void>;
}

/** Only presents shared UI; it never imports sessions, pages, or business actions. */
export function createPopupPresenter(
	host: HTMLElement,
	bridge: PopupWindowBridge,
	mount: (request: DesktopPopupRequest, finish: (result: DesktopPopupResult) => void) => PopupMount,
) {
	let current: { request: DesktopPopupRequest; mounted: PopupMount; finishing: boolean } | null = null;
	const closedRequests = new Set<string>();
	const clear = (requestId: string) => {
		closedRequests.add(requestId);
		if (closedRequests.size > 32) closedRequests.delete(closedRequests.values().next().value!);
		if (current?.request.requestId !== requestId) return;
		current.mounted.dispose();
		current = null;
		host.replaceChildren();
		host.style.removeProperty('width');
		document.documentElement.classList.remove('popup-measuring');
	};
	const finish = async (requestId: string, result: DesktopPopupResult) => {
		if (current?.request.requestId !== requestId || current.finishing) return;
		current.finishing = true;
		try {
			await bridge.resolve(requestId, result);
			clear(requestId);
		} catch (error) {
			console.error('Popup could not finish', error);
			// A rejected value must never leave a blank window with its owner disabled.
			try {
				await bridge.resolve(requestId, null);
				clear(requestId);
			} catch (cancelError) {
				console.error('Popup cancellation failed', cancelError);
				if (current?.request.requestId === requestId) current.finishing = false;
			}
		}
	};
	const present = async (request: DesktopPopupRequest) => {
		if (closedRequests.has(request.requestId) || current?.request.requestId === request.requestId) return;
		if (current) clear(current.request.requestId);
		const root = document.documentElement;
		root.lang = request.locale;
		root.style.colorScheme = request.theme;
		root.dataset.popupKind = request.kind;
		root.classList.add('popup-measuring');
		const width = request.kind === 'menu' ? Math.min(572, Math.max(192, request.minWidth + 12)) : 412;
		const maxHeight = request.kind === 'menu' ? 492 : 652;
		root.style.setProperty('--popup-max-height', `${maxHeight}px`);
		host.style.width = `${width}px`;
		try {
			const mounted = mount(request, (result) => void finish(request.requestId, result));
			current = { request, mounted, finishing: false };
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			if (current?.request.requestId !== request.requestId || current.finishing) return;
			// scrollHeight rounds to the nearest pixel; preserve fractional line/border
			// heights so a short dialog does not acquire a one-pixel scrollbar.
			const contentHeight = Math.max(host.scrollHeight, host.getBoundingClientRect().height);
			const height = Math.min(maxHeight, Math.max(40, Math.ceil(contentHeight)));
			await bridge.ready(request.requestId, width, height);
			if (current?.request.requestId !== request.requestId || current.finishing) return;
			host.style.removeProperty('width');
			root.classList.remove('popup-measuring');
			mounted.focus();
		} catch (error) {
			console.error('Popup could not render', error);
			if (current?.request.requestId === request.requestId) await finish(request.requestId, null);
			else {
				if (!current) {
					host.replaceChildren();
					host.style.removeProperty('width');
					root.classList.remove('popup-measuring');
				}
				await bridge.resolve(request.requestId, null).catch(console.error);
			}
		}
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.isComposing || event.defaultPrevented || !current) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			void finish(current.request.requestId, null);
		} else if (event.key === 'Tab' && current.request.kind !== 'menu') {
			const controls = [
				...host.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]'),
			].filter((node) => !node.closest('[hidden], [inert]') && getComputedStyle(node).display !== 'none');
			const index = controls.indexOf(document.activeElement as HTMLElement);
			if (
				controls.length &&
				((event.shiftKey && index <= 0) || (!event.shiftKey && (index < 0 || index === controls.length - 1)))
			) {
				event.preventDefault();
				controls[event.shiftKey ? controls.length - 1 : 0].focus();
			}
		}
	};
	document.addEventListener('keydown', onKeyDown);
	return {
		present,
		clear,
		dispose() {
			document.removeEventListener('keydown', onKeyDown);
			if (current) clear(current.request.requestId);
		},
	};
}
