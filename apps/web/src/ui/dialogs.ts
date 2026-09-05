import { buttonMarkup, dialogActionsMarkup, formFieldMarkup, html, inputMarkup } from './markup';
import { onDisconnect } from './lifecycle';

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
	const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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

export function openConfirmDialog(
	title: string,
	message: string,
	confirmLabel: string,
	cancelLabel: string,
): Promise<boolean> {
	return new Promise((resolve) => {
		const dialog = createModalDialog('small', 'confirm-dialog');
		dialog.setAttribute('aria-labelledby', 'confirm-dialog-title');
		dialog.innerHTML = `<form method="dialog" class="dialog-body confirm-dialog-body"><h2 id="confirm-dialog-title">${html(title)}</h2>${message ? `<p class="muted">${html(message)}</p>` : ''}${dialogActionsMarkup(
			[
				buttonMarkup({
					label: confirmLabel,
					tone: 'danger',
					type: 'submit',
					attributes: { value: 'confirm' },
				}),
				buttonMarkup({
					label: cancelLabel,
					type: 'submit',
					attributes: { value: 'cancel', autofocus: true },
				}),
			],
		)}</form>`;
		showModalDialog(dialog, {
			dismissOnBackdrop: true,
			onClose: () => resolve(dialog.returnValue === 'confirm'),
		});
	});
}

export function openTextInputDialog(
	title: string,
	label: string,
	initial: string,
	saveLabel: string,
	cancelLabel: string,
): Promise<string | null> {
	return new Promise((resolve) => {
		const dialog = createModalDialog('small', 'input-dialog');
		dialog.setAttribute('aria-labelledby', 'input-dialog-title');
		dialog.innerHTML = `<form method="dialog" class="dialog-body"><h2 id="input-dialog-title">${html(title)}</h2>${formFieldMarkup(
			{
				label,
				controlId: 'dialog-value',
				control: inputMarkup({
					className: 'input',
					value: initial,
					attributes: { id: 'dialog-value', required: true, autocomplete: 'off' },
				}),
			},
		)}${dialogActionsMarkup([
			buttonMarkup({
				label: cancelLabel,
				type: 'submit',
				attributes: { value: 'cancel', formnovalidate: true },
			}),
			buttonMarkup({
				label: saveLabel,
				tone: 'primary',
				type: 'submit',
				attributes: { value: 'confirm' },
			}),
		])}</form>`;
		const input = dialog.querySelector<HTMLInputElement>('#dialog-value');
		if (!input) throw new Error('Text input dialog is missing its input control');
		showModalDialog(dialog, {
			dismissOnBackdrop: true,
			onClose: () => {
				const value = dialog.returnValue === 'confirm' ? input.value.trim() : null;
				resolve(value);
			},
		});
		input.select();
	});
}
