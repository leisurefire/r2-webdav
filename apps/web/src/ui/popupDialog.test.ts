/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import type { ConfirmPopupRequest, InputPopupRequest } from '../platform/desktopPopupTypes';
import { MAX_POPUP_INPUT_BYTES, mountPopupDialog, type PopupDialogHandle } from './popupDialog';

const confirmRequest: ConfirmPopupRequest = {
	kind: 'confirm',
	tone: 'danger',
	requestId: 'confirm-1',
	theme: 'light',
	locale: 'en',
	title: 'Delete folder?',
	message: 'Folder name\nThe files will be deleted.',
	confirmLabel: 'Delete',
	cancelLabel: 'Cancel',
};
const inputRequest: InputPopupRequest = {
	kind: 'input',
	requestId: 'input-1',
	theme: 'dark',
	locale: 'en',
	title: 'Rename folder',
	label: 'Name',
	initial: 'Old folder',
	saveLabel: 'Save',
	cancelLabel: 'Cancel',
};
const handles: PopupDialogHandle[] = [];

afterEach(() => {
	for (const handle of handles.splice(0)) handle.dispose();
	document.body.replaceChildren();
});

function mount(request: ConfirmPopupRequest | InputPopupRequest) {
	const host = document.createElement('main');
	document.body.append(host);
	const finish = vi.fn();
	const handle = mountPopupDialog(host, request, finish);
	handles.push(handle);
	return { host, handle, finish };
}

it('uses escaped content and associates the title and multiline message with the surface', () => {
	const { host, handle } = mount({
		...confirmRequest,
		title: '<img src=x onerror=alert(1)>',
		message: '<script>bad()</script>\nnext line',
	});
	expect(host.querySelector('img, script')).toBeNull();
	expect(document.getElementById(host.getAttribute('aria-labelledby')!)?.textContent).toBe(
		'<img src=x onerror=alert(1)>',
	);
	expect(document.getElementById(host.getAttribute('aria-describedby')!)?.textContent).toBe(
		'<script>bad()</script>\nnext line',
	);
	const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')];
	expect(buttons.map((button) => button.textContent)).toEqual(['Cancel', 'Delete']);
	handle.focus();
	expect(document.activeElement).toBe(buttons[0]);
});

it('resolves confirmation once even if the form is submitted or cancelled repeatedly', () => {
	const { host, finish } = mount(confirmRequest);
	const form = host.querySelector('form')!;
	form.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	form.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	host.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click();
	expect(finish).toHaveBeenCalledExactlyOnceWith(true);
	expect([...host.querySelectorAll<HTMLButtonElement>('button')].every((button) => button.disabled)).toBe(true);
});

it('focuses and selects the initial value, rejects whitespace, then returns the corrected trimmed value', () => {
	const { host, handle, finish } = mount(inputRequest);
	const input = host.querySelector<HTMLInputElement>('input')!;
	const form = host.querySelector('form')!;
	handle.focus();
	expect(document.activeElement).toBe(input);
	expect(input.selectionStart).toBe(0);
	expect(input.selectionEnd).toBe('Old folder'.length);
	input.value = '  \t  ';
	form.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	expect(finish).not.toHaveBeenCalled();
	expect(input.getAttribute('aria-invalid')).toBe('true');
	expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe('Enter a value.');
	expect(document.activeElement).toBe(input);
	input.value = '  New folder  ';
	input.dispatchEvent(new Event('input'));
	expect(input.hasAttribute('aria-invalid')).toBe(false);
	expect(host.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);
	form.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	expect(finish).toHaveBeenCalledExactlyOnceWith('New folder');
});

it('cancels input without validating it and disposes stale listeners before reusing the host', () => {
	const { host, handle, finish } = mount({ ...inputRequest, initial: '' });
	const oldForm = host.querySelector('form')!;
	host.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click();
	expect(finish).toHaveBeenCalledExactlyOnceWith(null);
	handle.dispose();
	const nextFinish = vi.fn();
	const next = mountPopupDialog(host, confirmRequest, nextFinish);
	handles.push(next);
	oldForm.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	expect(finish).toHaveBeenCalledTimes(1);
	expect(nextFinish).not.toHaveBeenCalled();
	next.focus();
	host.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click();
	expect(nextFinish).toHaveBeenCalledExactlyOnceWith(false);
});

it('announces validation in the request language without loading application state', () => {
	const { host, finish } = mount({ ...inputRequest, locale: 'zh', initial: '' });
	host.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
	expect(host.querySelector('[role="alert"]')?.textContent).toBe('请输入内容。');
	expect(finish).not.toHaveBeenCalled();
});

it.each([
	{ locale: 'en' as const, value: '汉'.repeat(2731), message: 'This value is too long. Shorten it and try again.' },
	{ locale: 'zh' as const, value: '🙂'.repeat(2049), message: '内容过长，请缩短后重试。' },
])(
	'preserves over-limit UTF-8 input and announces the $locale error without submitting',
	({ locale, value, message }) => {
		const { host, finish } = mount({ ...inputRequest, locale });
		const input = host.querySelector<HTMLInputElement>('input')!;
		input.value = `  ${value}  `;
		host.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
		expect(new TextEncoder().encode(value).byteLength).toBeGreaterThan(MAX_POPUP_INPUT_BYTES);
		expect(finish).not.toHaveBeenCalled();
		expect(input.value).toBe(`  ${value}  `);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
		expect(document.activeElement).toBe(input);
		input.value = '  Corrected  ';
		input.dispatchEvent(new Event('input'));
		host.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
		expect(finish).toHaveBeenCalledExactlyOnceWith('Corrected');
	},
);

it.each(['a'.repeat(8192), '汉'.repeat(2730) + 'ab', '🙂'.repeat(2048)])(
	'accepts a trimmed input at the exact native UTF-8 limit',
	(value) => {
		const { host, finish } = mount(inputRequest);
		const input = host.querySelector<HTMLInputElement>('input')!;
		expect(new TextEncoder().encode(value).byteLength).toBe(MAX_POPUP_INPUT_BYTES);
		input.value = ` ${value} `;
		host.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
		expect(finish).toHaveBeenCalledExactlyOnceWith(value);
	},
);
