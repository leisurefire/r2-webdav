// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModalDialog, showModalDialog } from './dialogs';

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
