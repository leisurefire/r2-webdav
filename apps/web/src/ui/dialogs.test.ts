// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createModalDialog, openConfirmDialog, openTextInputDialog, showModalDialog } from './dialogs';

describe('modal dialog focus', () => {
	afterEach(() => {
		document.body.replaceChildren();
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	});

	function installShowModal(implementation: (this: HTMLDialogElement) => void): void {
		Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
			configurable: true,
			value: vi.fn(implementation),
		});
	}

	it('returns focus to the invoking control after the dialog closes', () => {
		const opener = document.createElement('button');
		opener.textContent = 'Open';
		document.body.append(opener);
		opener.focus();

		installShowModal(function () {
			this.setAttribute('open', '');
		});
		const dialog = createModalDialog('small');
		const close = document.createElement('button');
		dialog.append(close);
		showModalDialog(dialog);
		close.focus();

		dialog.dispatchEvent(new Event('close'));

		expect(document.activeElement).toBe(opener);
		expect(dialog.isConnected).toBe(false);
	});

	it('does not steal focus selected by the close workflow', () => {
		const opener = document.createElement('button');
		const destination = document.createElement('button');
		document.body.append(opener, destination);
		opener.focus();
		installShowModal(() => {});
		const dialog = createModalDialog('small');
		showModalDialog(dialog, { onClose: () => destination.focus() });

		dialog.dispatchEvent(new Event('close'));

		expect(document.activeElement).toBe(destination);
	});

	it('runs cleanup once when navigation removes a dialog without a close event', async () => {
		installShowModal(() => {});
		const dialog = createModalDialog('small');
		const onClose = vi.fn();
		showModalDialog(dialog, { onClose });
		dialog.remove();
		await Promise.resolve();
		expect(onClose).toHaveBeenCalledOnce();
		dialog.dispatchEvent(new Event('close'));
		expect(onClose).toHaveBeenCalledOnce();
	});
});

describe('shared browser forms', () => {
	const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
	beforeEach(() => {
		Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.setAttribute('open', '');
			},
		});
		Object.defineProperty(HTMLDialogElement.prototype, 'close', {
			configurable: true,
			value(this: HTMLDialogElement, result = '') {
				this.returnValue = result;
				this.removeAttribute('open');
				this.dispatchEvent(new Event('close'));
			},
		});
	});
	afterEach(() => {
		document.body.replaceChildren();
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
		if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose);
		else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
	});

	it('uses the shared confirmation form and returns focus after completing the action', async () => {
		const opener = document.createElement('button');
		document.body.append(opener);
		opener.focus();
		const result = openConfirmDialog('Delete folder?', 'Folder', 'Delete', 'Cancel');
		const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
		expect(dialog.querySelector('.shared-dialog-form')).not.toBeNull();
		expect(dialog.querySelector('[data-dialog-confirm].danger')).not.toBeNull();
		expect(document.activeElement).toBe(dialog.querySelector('[data-dialog-cancel]'));
		dialog.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click();
		expect(await result).toBe(true);
		expect(dialog.isConnected).toBe(false);
		expect(document.activeElement).toBe(opener);
	});

	it('styles a new import as a primary action with the same focus and cancellation behavior', async () => {
		const result = openConfirmDialog('Import?', 'Backup', 'Import', 'Cancel', 'primary');
		const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
		expect(dialog.querySelector('[data-dialog-confirm].primary')).not.toBeNull();
		expect(document.activeElement).toBe(dialog.querySelector('[data-dialog-cancel]'));
		dialog.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click();
		expect(await result).toBe(false);
	});

	it('keeps an invalid text prompt open and completes with the corrected trimmed value', async () => {
		const result = openTextInputDialog('Rename', 'Name', '', 'Save', 'Cancel');
		const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
		const input = dialog.querySelector<HTMLInputElement>('input')!;
		input.value = '   ';
		dialog.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click();
		expect(dialog.open).toBe(true);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		input.value = ' Corrected ';
		input.dispatchEvent(new Event('input'));
		dialog.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click();
		expect(await result).toBe('Corrected');
		expect(dialog.isConnected).toBe(false);
	});

	it('returns the cancellation value when a text prompt is dismissed externally', async () => {
		const result = openTextInputDialog('Rename', 'Name', 'Draft', 'Save', 'Cancel');
		const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
		dialog.close('cancel');
		expect(await result).toBeNull();
		expect(document.querySelector('.shared-dialog-form')).toBeNull();
	});
});
