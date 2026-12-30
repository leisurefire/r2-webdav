// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('../platform/desktop', () => ({ isDesktop: true, desktopInvoke: invoke }));
import { openConfirmDialog, openTextInputDialog } from './dialogs';

beforeEach(() => setLocale('en'));

afterEach(() => {
	invoke.mockReset();
	document.body.replaceChildren();
});

it.each([true, false])('uses the owned confirmation result %s without an in-page modal', async (result) => {
	invoke.mockResolvedValue(result);
	expect(await openConfirmDialog('Discard changes?', 'Changes will be lost.', 'Discard', 'Cancel')).toBe(result);
	expect(invoke).toHaveBeenCalledWith('desktop_confirm', {
		title: 'Discard changes?',
		message: 'Changes will be lost.',
		confirmLabel: 'Discard',
		tone: 'danger',
		cancelLabel: 'Cancel',
		locale: 'en',
	});
	expect(document.querySelector('dialog')).toBeNull();
});

it('passes the primary action tone to the owned confirmation', async () => {
	invoke.mockResolvedValue(true);
	await openConfirmDialog('Import?', 'Backup', 'Import', 'Cancel', 'primary');
	expect(invoke).toHaveBeenCalledWith('desktop_confirm', expect.objectContaining({ tone: 'primary' }));
});

it.each(['New folder', null])('uses the owned text prompt result %s without an in-page modal', async (result) => {
	setLocale('zh');
	invoke.mockResolvedValue(result);
	expect(await openTextInputDialog('Rename folder', 'Name', 'Old folder', 'Save', 'Cancel')).toBe(result);
	expect(invoke).toHaveBeenCalledWith('desktop_prompt', {
		title: 'Rename folder',
		label: 'Name',
		initial: 'Old folder',
		saveLabel: 'Save',
		cancelLabel: 'Cancel',
		locale: 'zh',
	});
	expect(document.querySelector('dialog')).toBeNull();
});
