/** @vitest-environment jsdom */

import { afterEach, expect, it } from 'vitest';
import { readLocale, setLocale, t } from './i18n';
import { replacementMessage, uploadResultMessage } from './pages/fileMessages';

afterEach(() => {
	localStorage.removeItem('r2_locale');
	setLocale('en');
});

it('prefers the saved UI language and updates the document on each switch', () => {
	localStorage.setItem('r2_locale', 'zh');
	setLocale(readLocale());
	expect(document.documentElement.lang).toBe('zh-CN');
	expect(t('copyCode')).toBe('复制代码');
	setLocale('en');
	expect(document.documentElement.lang).toBe('en');
	expect(t('copyCode')).toBe('Copy code');
});

it('uses complete file messages for single, multiple and partial uploads', () => {
	setLocale('en');
	expect(replacementMessage(1)).toContain('One file');
	expect(replacementMessage(2)).toContain('2 files');
	expect(uploadResultMessage(1, [])).toBe('Uploaded 1 file');
	expect(uploadResultMessage(1000, [])).toBe('Uploaded 1,000 files');
	expect(uploadResultMessage(1, ['a.txt'])).toBe('Uploaded 1. Failed to upload 1. a.txt');
	setLocale('zh');
	expect(replacementMessage(1)).toBe('将覆盖 1 个同名文件。');
	expect(uploadResultMessage(0, ['a.txt'])).toBe('已上传 0 个文件，1 个失败。a.txt');
});
