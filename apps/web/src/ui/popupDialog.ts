import type { ConfirmPopupRequest, InputPopupRequest } from '../platform/desktopPopupTypes';
import { buttonMarkup, dialogActionsMarkup, formFieldMarkup, html, inputMarkup } from './markup';

export interface PopupDialogHandle {
	focus(): void;
	dispose(): void;
}

let dialogSequence = 0;
// Match the native popup result limit; JavaScript string length counts UTF-16 code units.
export const MAX_POPUP_INPUT_BYTES = 8192;
const inputEncoder = new TextEncoder();

/** The same form is mounted in a browser dialog or the desktop's owned WebView. */
export function mountPopupDialog(
	host: HTMLElement,
	request: ConfirmPopupRequest | InputPopupRequest,
	finish: (result: boolean | string | null) => void,
): PopupDialogHandle {
	const id = `shared-dialog-${++dialogSequence}`;
	const titleId = `${id}-title`;
	const messageId = `${id}-message`;
	const inputId = `${id}-input`;
	const validationId = `${id}-validation`;
	const isInput = request.kind === 'input';
	const content =
		request.kind === 'input'
			? formFieldMarkup({
					label: request.label,
					controlId: inputId,
					control: inputMarkup({
						className: 'input',
						value: request.initial,
						attributes: { id: inputId, required: true, autocomplete: 'off', 'data-dialog-input': true },
					}),
				})
			: request.message
				? `<p class="muted shared-dialog-message" id="${messageId}">${html(request.message)}</p>`
				: '';
	host.classList.add('shared-dialog-host');
	host.setAttribute('aria-labelledby', titleId);
	if (request.kind === 'confirm' && request.message) host.setAttribute('aria-describedby', messageId);
	else host.removeAttribute('aria-describedby');
	host.innerHTML = `<form class="dialog-body shared-dialog-form" novalidate>
		<div class="shared-dialog-content"><h2 id="${titleId}">${html(request.title)}</h2>${content}${isInput ? `<p class="shared-dialog-validation" id="${validationId}" role="alert" hidden></p>` : ''}</div>
		${dialogActionsMarkup([
			buttonMarkup({
				label: request.cancelLabel,
				type: 'button',
				attributes: { 'data-dialog-cancel': true, autofocus: !isInput },
			}),
			buttonMarkup({
				label: request.kind === 'input' ? request.saveLabel : request.confirmLabel,
				tone: request.kind === 'input' ? 'primary' : 'danger',
				type: 'submit',
				attributes: { 'data-dialog-confirm': true },
			}),
		])}
	</form>`;
	const form = host.querySelector<HTMLFormElement>('form')!;
	const input = form.querySelector<HTMLInputElement>('[data-dialog-input]');
	const cancel = form.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!;
	const validation = form.querySelector<HTMLElement>('.shared-dialog-validation');
	let disposed = false;
	let settled = false;
	const complete = (result: boolean | string | null) => {
		if (disposed || settled) return;
		settled = true;
		for (const button of form.querySelectorAll<HTMLButtonElement>('button')) button.disabled = true;
		finish(result);
	};
	const cancelDialog = () => complete(isInput ? null : false);
	const clearValidation = () => {
		input?.removeAttribute('aria-invalid');
		input?.removeAttribute('aria-describedby');
		if (validation) {
			validation.hidden = true;
			validation.textContent = '';
		}
	};
	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		if (disposed || settled) return;
		if (!input) {
			complete(true);
			return;
		}
		const value = input.value.trim();
		const validationMessage = !value
			? request.locale === 'zh'
				? '请输入内容。'
				: 'Enter a value.'
			: inputEncoder.encode(value).byteLength > MAX_POPUP_INPUT_BYTES
				? request.locale === 'zh'
					? '内容过长，请缩短后重试。'
					: 'This value is too long. Shorten it and try again.'
				: null;
		if (validationMessage) {
			input.setAttribute('aria-invalid', 'true');
			input.setAttribute('aria-describedby', validationId);
			if (validation) {
				validation.textContent = validationMessage;
				validation.hidden = false;
			}
			input.focus();
			return;
		}
		complete(value);
	};
	form.addEventListener('submit', submit);
	cancel.addEventListener('click', cancelDialog);
	input?.addEventListener('input', clearValidation);
	return {
		focus() {
			if (disposed || settled || !host.isConnected) return;
			if (input) {
				input.focus({ preventScroll: true });
				input.select();
			} else cancel.focus({ preventScroll: true });
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			form.removeEventListener('submit', submit);
			cancel.removeEventListener('click', cancelDialog);
			input?.removeEventListener('input', clearValidation);
			form.remove();
			if (host.getAttribute('aria-labelledby') === titleId) {
				host.removeAttribute('aria-labelledby');
				host.removeAttribute('aria-describedby');
				host.classList.remove('shared-dialog-host');
			}
		},
	};
}
