import './styles.css';
import './styles/tokens.css';
import './styles/components.css';
import './styles/desktop.css';
import './styles/notes.css';
import './styles/ai.css';
import './styles/desktopPopup.css';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createPopupPresenter } from './platform/desktopPopupWindow';
import { mountPopupMenu } from './platform/desktopPopupMenu';
import { mountPopupDialog } from './ui/popupDialog';
import type { DesktopPopupRequest } from './platform/desktopPopupTypes';

async function initializePopup() {
	const host = document.querySelector<HTMLElement>('#popup-root')!;
	const presenter = createPopupPresenter(
		host,
		{
			ready: (requestId, width, height) => invoke('desktop_popup_ready', { requestId, width, height }),
			resolve: (requestId, result) => invoke('desktop_popup_resolve', { requestId, result }),
		},
		(request, finish) => {
			const content = document.createElement('div');
			content.className = 'desktop-popup-content';
			if (request.kind !== 'menu') {
				content.setAttribute('role', request.kind === 'confirm' ? 'alertdialog' : 'dialog');
				content.setAttribute('aria-modal', 'true');
			}
			host.replaceChildren(content);
			return request.kind === 'menu'
				? mountPopupMenu(content, request, finish)
				: mountPopupDialog(content, request, finish);
		},
	);
	const window = getCurrentWindow();
	let receivedEvent = false;
	// Subscribe before the init snapshot; request identity makes either delivery order safe.
	const stopRequests = await window.listen<DesktopPopupRequest>('truespace:popup-request', ({ payload }) => {
		receivedEvent = true;
		void presenter.present(payload);
	});
	const stopClosed = await window.listen<{ requestId: string }>('truespace:popup-closed', ({ payload }) => {
		presenter.clear(payload.requestId);
	});
	const request = await invoke<DesktopPopupRequest | null>('desktop_popup_init');
	if (request && !receivedEvent) await presenter.present(request);
	addEventListener(
		'pagehide',
		() => {
			stopRequests();
			stopClosed();
			presenter.dispose();
		},
		{ once: true },
	);
}

void initializePopup().catch(console.error);
