import { isDesktop } from './desktop';
import { locale, t } from '../i18n';

const dragSurfaces = '.sidebar-head, .workspace-top-row, #desktop-window-bar';
const interactive =
	'button, a, input, textarea, select, label, summary, [role="button"], [role="menuitem"], [contenteditable="true"], [data-no-drag]';

/** The workspace toolbar doubles as the caption; its controls remain normal controls. */
export function isWindowDragTarget(target: EventTarget | null): boolean {
	return target instanceof Element && Boolean(target.closest(dragSurfaces)) && !target.closest(interactive);
}

export async function installDesktopChrome(kind: 'main' | 'settings' | 'shortcuts' = 'main'): Promise<void> {
	if (!isDesktop) return;
	document.documentElement.dataset.desktopWindow = kind;
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	const window = getCurrentWindow();
	const bar = document.createElement('header');
	bar.id = 'desktop-window-bar';
	const updateTitle = () => {
		bar.setAttribute('aria-label', locale === 'zh' ? '窗口' : 'Window');
		bar.textContent =
			kind === 'settings'
				? t('settings')
				: kind === 'shortcuts'
					? locale === 'zh'
						? '快捷键'
						: 'Keyboard shortcuts'
					: 'TrueSpace';
	};
	updateTitle();
	document.addEventListener('truespace:locale-changed', updateTitle);
	document.body.prepend(bar);
	document.addEventListener('mousedown', (event) => {
		if (event.button !== 0 || event.defaultPrevented || !isWindowDragTarget(event.target)) return;
		event.preventDefault();
		void (event.detail === 2 ? window.toggleMaximize() : window.startDragging()).catch(console.error);
	});
	const syncFocus = (focused: boolean) => {
		document.documentElement.dataset.windowFocused = String(focused);
	};
	const unlisten = await window.onFocusChanged(({ payload }) => syncFocus(payload));
	syncFocus(await window.isFocused());
	addEventListener('pagehide', unlisten, { once: true });
}
