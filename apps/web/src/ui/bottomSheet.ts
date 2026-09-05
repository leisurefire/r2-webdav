import { onDisconnect } from './lifecycle';
import { MOBILE_VIEWPORT_QUERY } from './viewport';
import { createButtonElement } from './elements';

export interface BottomSheetHandle {
	requestClose: () => void;
	destroy: () => void;
}

export interface BottomSheetOptions {
	label?: string;
	closeLabel?: string;
	initialFocus?: string;
}

/** Adds the shared mobile sheet affordances to a panel without changing desktop layout. */
export function mountBottomSheet(
	panel: HTMLElement,
	onClose: () => void,
	options: BottomSheetOptions = {},
): BottomSheetHandle {
	const mobile = matchMedia(MOBILE_VIEWPORT_QUERY).matches;
	const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const previousRole = panel.getAttribute('role');
	const previousAriaModal = panel.getAttribute('aria-modal');
	const previousAriaLabel = panel.getAttribute('aria-label');
	const previousTabIndex = panel.getAttribute('tabindex');
	if (mobile) {
		panel.setAttribute('role', 'dialog');
		panel.setAttribute('aria-modal', 'true');
		panel.setAttribute(
			'aria-label',
			options.label ??
				panel.getAttribute('aria-label') ??
				(document.documentElement.lang.startsWith('zh') ? '操作面板' : 'Action panel'),
		);
		panel.tabIndex = -1;
	}
	const viewport = mobile ? window.visualViewport : null;
	let baselineViewportHeight = viewport?.height ?? window.innerHeight;
	let viewportFrame = 0;
	let scrollFrame = 0;
	let focusFrame = 0;
	let focusTimer = 0;
	let destroyed = false;
	const sheetId = crypto.randomUUID();
	if (mobile) history.pushState({ ...history.state, bottomSheetId: sheetId }, '', location.href);
	const requestClose = () => {
		if (destroyed) return;
		if (mobile && history.state?.bottomSheetId === sheetId) history.back();
		else onClose();
	};
	const backdrop = createButtonElement({ className: 'bottom-sheet-backdrop' });
	backdrop.setAttribute(
		'aria-label',
		options.closeLabel ?? (document.documentElement.lang.startsWith('zh') ? '关闭' : 'Close'),
	);
	panel.classList.add('bottom-sheet');
	panel.parentElement?.insertBefore(backdrop, panel);
	const scrollNode = panel.querySelector<HTMLElement>('[data-bottom-sheet-scroll]');
	const syncViewport = () => {
		if (!mobile || destroyed) return;
		if (viewportFrame) cancelAnimationFrame(viewportFrame);
		viewportFrame = requestAnimationFrame(() => {
			viewportFrame = 0;
			if (destroyed || !panel.isConnected) return;
			const availableHeight = viewport?.height ?? window.innerHeight;
			const viewportTop = viewport?.offsetTop ?? 0;
			const keyboardInset = Math.max(0, window.innerHeight - availableHeight - viewportTop);
			const active = document.activeElement;
			const editing =
				active instanceof HTMLElement &&
				panel.contains(active) &&
				(active.matches('input, textarea, select') || active.isContentEditable);
			if (!editing) baselineViewportHeight = Math.max(baselineViewportHeight, availableHeight);
			const keyboardOpen = editing && Math.max(keyboardInset, baselineViewportHeight - availableHeight) > 72;
			const nearBottom = scrollNode
				? scrollNode.scrollHeight - scrollNode.scrollTop - scrollNode.clientHeight < 80
				: false;
			panel.style.setProperty('--bottom-sheet-viewport-height', `${availableHeight}px`);
			panel.style.setProperty('--bottom-sheet-keyboard-offset', `${keyboardOpen ? keyboardInset : 0}px`);
			panel.classList.toggle('is-keyboard-open', keyboardOpen);
			if (scrollFrame) cancelAnimationFrame(scrollFrame);
			scrollFrame = requestAnimationFrame(() => {
				scrollFrame = 0;
				if (destroyed || !panel.isConnected) return;
				if (scrollNode && (nearBottom || keyboardOpen)) scrollNode.scrollTop = scrollNode.scrollHeight;
			});
		});
	};
	const onFocusChange = () => {
		window.clearTimeout(focusTimer);
		focusTimer = window.setTimeout(() => {
			focusTimer = 0;
			syncViewport();
		}, 0);
	};
	viewport?.addEventListener('resize', syncViewport);
	viewport?.addEventListener('scroll', syncViewport);
	window.addEventListener('resize', syncViewport);
	panel.addEventListener('focusin', onFocusChange);
	panel.addEventListener('focusout', onFocusChange);
	const focusableSelector =
		'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
	const onKeydown = (event: KeyboardEvent) => {
		if (!mobile) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			requestClose();
			return;
		}
		if (event.key !== 'Tab') return;
		const focusable = [...panel.querySelectorAll<HTMLElement>(focusableSelector)].filter(
			(item) => !item.hidden && item.offsetParent !== null,
		);
		if (!focusable.length) {
			event.preventDefault();
			panel.focus();
			return;
		}
		const first = focusable[0];
		const last = focusable.at(-1)!;
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	};
	panel.addEventListener('keydown', onKeydown);
	syncViewport();
	if (mobile) {
		focusFrame = requestAnimationFrame(() => {
			focusFrame = 0;
			if (destroyed || !panel.isConnected) return;
			panel.querySelector<HTMLElement>(options.initialFocus ?? focusableSelector)?.focus();
		});
	}
	const onBackdrop = () => requestClose();
	backdrop.addEventListener('click', onBackdrop);
	const head = panel.querySelector<HTMLElement>('.workspace-rail-head, .sidebar-context-head');
	let startY: number | null = null;
	const onPointerDown = (event: PointerEvent) => {
		if (event.pointerType === 'mouse') return;
		startY = event.clientY;
	};
	const onPointerUp = (event: PointerEvent) => {
		if (startY !== null && event.clientY - startY > 56) requestClose();
		startY = null;
	};
	head?.addEventListener('pointerdown', onPointerDown);
	head?.addEventListener('pointerup', onPointerUp);
	const onPointerCancel = () => {
		startY = null;
	};
	head?.addEventListener('pointercancel', onPointerCancel);
	const onCloseRequest = () => onClose();
	panel.addEventListener('r2:close-bottom-sheet', onCloseRequest);
	let unregisterDisconnect = () => {};
	const handle: BottomSheetHandle = {
		requestClose,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			unregisterDisconnect();
			if (viewportFrame) cancelAnimationFrame(viewportFrame);
			if (scrollFrame) cancelAnimationFrame(scrollFrame);
			if (focusFrame) cancelAnimationFrame(focusFrame);
			window.clearTimeout(focusTimer);
			viewport?.removeEventListener('resize', syncViewport);
			viewport?.removeEventListener('scroll', syncViewport);
			window.removeEventListener('resize', syncViewport);
			panel.removeEventListener('focusin', onFocusChange);
			panel.removeEventListener('focusout', onFocusChange);
			panel.removeEventListener('keydown', onKeydown);
			backdrop.removeEventListener('click', onBackdrop);
			head?.removeEventListener('pointerdown', onPointerDown);
			head?.removeEventListener('pointerup', onPointerUp);
			head?.removeEventListener('pointercancel', onPointerCancel);
			panel.removeEventListener('r2:close-bottom-sheet', onCloseRequest);
			backdrop.remove();
			panel.style.removeProperty('--bottom-sheet-viewport-height');
			panel.style.removeProperty('--bottom-sheet-keyboard-offset');
			panel.classList.remove('is-keyboard-open');
			panel.classList.remove('bottom-sheet');
			if (previousRole === null) panel.removeAttribute('role');
			else panel.setAttribute('role', previousRole);
			if (previousAriaModal === null) panel.removeAttribute('aria-modal');
			else panel.setAttribute('aria-modal', previousAriaModal);
			if (previousAriaLabel === null) panel.removeAttribute('aria-label');
			else panel.setAttribute('aria-label', previousAriaLabel);
			if (previousTabIndex === null) panel.removeAttribute('tabindex');
			else panel.setAttribute('tabindex', previousTabIndex);
			const currentFocus = document.activeElement;
			if (
				previouslyFocused?.isConnected &&
				!previouslyFocused.matches(':disabled') &&
				!previouslyFocused.closest('[inert]') &&
				(currentFocus === document.body ||
					currentFocus === backdrop ||
					currentFocus === panel ||
					panel.contains(currentFocus))
			)
				previouslyFocused.focus();
		},
	};
	// Let the owner clear its open-state as well as the sheet listeners when its panel is removed by navigation.
	unregisterDisconnect = onDisconnect(panel, () => {
		try {
			onClose();
		} finally {
			handle.destroy();
		}
	});
	return handle;
}
