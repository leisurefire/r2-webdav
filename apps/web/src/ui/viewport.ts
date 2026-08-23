interface ViewportSnapshot {
	height: number;
	width: number;
	offsetTop: number;
	offsetLeft: number;
	keyboardInset: number;
}

export const MOBILE_VIEWPORT_QUERY = '(max-width: 760px), ((max-height: 500px) and (pointer: coarse))';
export const COMPACT_MOBILE_VIEWPORT_QUERY = '(max-width: 720px), ((max-height: 500px) and (pointer: coarse))';

function editableElement(): HTMLElement | null {
	const active = document.activeElement;
	if (!(active instanceof HTMLElement)) return null;
	return active.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, select') ||
		active.isContentEditable
		? active
		: null;
}

function viewportSnapshot(): ViewportSnapshot {
	const viewport = window.visualViewport;
	const height = viewport?.height ?? window.innerHeight;
	const width = viewport?.width ?? window.innerWidth;
	const offsetTop = viewport?.offsetTop ?? 0;
	const offsetLeft = viewport?.offsetLeft ?? 0;
	const layoutHeight = Math.max(document.documentElement.clientHeight, window.innerHeight);
	return {
		height,
		width,
		offsetTop,
		offsetLeft,
		keyboardInset: Math.max(0, layoutHeight - height - offsetTop),
	};
}

/**
 * Keeps full-screen overlays aligned to the part of the page that is actually
 * visible. Dynamic viewport units handle browser chrome; VisualViewport fills
 * the remaining Safari/keyboard gap without disabling pinch zoom.
 */
export function installViewportSync(): () => void {
	const root = document.documentElement;
	const viewport = window.visualViewport;
	let frame = 0;
	let restingHeight = viewport?.height ?? window.innerHeight;

	const commit = () => {
		frame = 0;
		const snapshot = viewportSnapshot();
		const editing = editableElement();
		if (!editing) restingHeight = Math.max(restingHeight, snapshot.height);
		const keyboardOpen = Boolean(editing && Math.max(snapshot.keyboardInset, restingHeight - snapshot.height) > 96);

		root.style.setProperty('--visual-viewport-height', `${Math.round(snapshot.height)}px`);
		root.style.setProperty('--visual-viewport-width', `${Math.round(snapshot.width)}px`);
		root.style.setProperty('--visual-viewport-offset-top', `${Math.max(0, Math.round(snapshot.offsetTop))}px`);
		root.style.setProperty('--visual-viewport-offset-left', `${Math.max(0, Math.round(snapshot.offsetLeft))}px`);
		root.style.setProperty('--keyboard-inset', `${Math.round(snapshot.keyboardInset)}px`);
		root.classList.toggle('has-virtual-keyboard', keyboardOpen);

		if (!(globalThis.CSS?.supports?.('height: 100dvh') ?? false)) {
			root.style.setProperty('--legacy-viewport-height', `${Math.round(window.innerHeight)}px`);
		}
	};
	const schedule = () => {
		if (frame) cancelAnimationFrame(frame);
		frame = requestAnimationFrame(commit);
	};
	const resetRestingHeight = () => {
		restingHeight = viewport?.height ?? window.innerHeight;
		schedule();
	};

	commit();
	window.addEventListener('resize', schedule, { passive: true });
	window.addEventListener('orientationchange', resetRestingHeight, { passive: true });
	document.addEventListener('focusin', schedule);
	document.addEventListener('focusout', schedule);
	viewport?.addEventListener('resize', schedule, { passive: true });
	viewport?.addEventListener('scroll', schedule, { passive: true });

	return () => {
		if (frame) cancelAnimationFrame(frame);
		window.removeEventListener('resize', schedule);
		window.removeEventListener('orientationchange', resetRestingHeight);
		document.removeEventListener('focusin', schedule);
		document.removeEventListener('focusout', schedule);
		viewport?.removeEventListener('resize', schedule);
		viewport?.removeEventListener('scroll', schedule);
		root.classList.remove('has-virtual-keyboard');
	};
}
