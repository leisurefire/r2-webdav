import { onDisconnect } from './lifecycle';
import { desktopInvoke, isDesktop } from '../platform/desktop';
import { locale } from '../i18n';
import type { ConfirmPopupRequest, InputPopupRequest } from '../platform/desktopPopupTypes';
import { mountPopupDialog } from './popupDialog';

export type ModalSize = 'small' | 'medium' | 'large';

export interface ShowModalOptions {
	dismissOnBackdrop?: boolean;
	onClose?: () => void;
}

export function createModalDialog(size: ModalSize, className = ''): HTMLDialogElement {
	const dialog = document.createElement('dialog');
	dialog.className = ['ui-modal', `ui-modal--${size}`, className].filter(Boolean).join(' ');
	return dialog;
}

export function showModalDialog(dialog: HTMLDialogElement, options: ShowModalOptions = {}): void {
	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	// An action inside a closed menu can no longer receive focus.
	const returnFocus =
		opener
			?.closest('[data-menu-popover]')
			?.closest('[data-action-menu]')
			?.querySelector<HTMLElement>('[data-menu-toggle]') ?? opener;
	const dismissOnBackdrop = (event: MouseEvent) => {
		if (options.dismissOnBackdrop && event.target === dialog) dialog.close('cancel');
	};
	let closed = false;
	let unregisterDisconnect = () => {};
	const finish = () => {
		if (closed) return;
		closed = true;
		unregisterDisconnect();
		dialog.removeEventListener('close', finish);
		dialog.removeEventListener('click', dismissOnBackdrop);
		try {
			options.onClose?.();
		} finally {
			const currentFocus = document.activeElement;
			dialog.remove();
			if (
				returnFocus?.isConnected &&
				!returnFocus.matches(':disabled') &&
				!returnFocus.closest('[inert]') &&
				(currentFocus === null ||
					currentFocus === document.body ||
					currentFocus === dialog ||
					dialog.contains(currentFocus))
			) {
				returnFocus.focus({ preventScroll: true });
			}
		}
	};
	dialog.addEventListener('click', dismissOnBackdrop);
	dialog.addEventListener('close', finish, { once: true });
	document.body.append(dialog);
	unregisterDisconnect = onDisconnect(dialog, finish);
	dialog.showModal();
}

export async function openConfirmDialog(
	title: string,
	message: string,
	confirmLabel: string,
	cancelLabel: string,
	tone: ConfirmPopupRequest['tone'] = 'danger',
): Promise<boolean> {
	if (isDesktop) {
		try {
			return await desktopInvoke<boolean>('desktop_confirm', {
				title,
				message,
				confirmLabel,
				cancelLabel,
				tone,
				locale,
			});
		} catch (error) {
			console.error('Desktop confirmation could not open', error);
		}
	}
	return (
		(await openSharedDialog({
			kind: 'confirm',
			tone,
			requestId: crypto.randomUUID(),
			theme: 'light',
			locale,
			title,
			message,
			confirmLabel,
			cancelLabel,
		})) === true
	);
}

export async function openTextInputDialog(
	title: string,
	label: string,
	initial: string,
	saveLabel: string,
	cancelLabel: string,
): Promise<string | null> {
	if (isDesktop) {
		try {
			return await desktopInvoke<string | null>('desktop_prompt', {
				title,
				label,
				initial,
				saveLabel,
				cancelLabel,
				locale,
			});
		} catch (error) {
			console.error('Desktop input dialog could not open', error);
		}
	}
	const result = await openSharedDialog({
		kind: 'input',
		requestId: crypto.randomUUID(),
		theme: 'light',
		locale,
		title,
		label,
		initial,
		saveLabel,
		cancelLabel,
	});
	return typeof result === 'string' ? result : null;
}

function openSharedDialog(request: ConfirmPopupRequest | InputPopupRequest): Promise<boolean | string | null> {
	return new Promise((resolve) => {
		const dialog = createModalDialog('small', request.kind === 'input' ? 'input-dialog' : 'confirm-dialog');
		let result: boolean | string | null = request.kind === 'input' ? null : false;
		const handle = mountPopupDialog(dialog, request, (next) => {
			result = next;
			dialog.close();
		});
		showModalDialog(dialog, {
			dismissOnBackdrop: true,
			onClose: () => {
				handle.dispose();
				resolve(result);
			},
		});
		handle.focus();
	});
}
