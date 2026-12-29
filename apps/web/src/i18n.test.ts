/** @vitest-environment jsdom */

import { pseudoLocalize } from './i18n/pseudo';
import { afterEach, expect, it } from 'vitest';
import { defineMessages, readLocale, setLocale, t } from './i18n';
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

it('keeps variables intact when languages reorder a sentence or values contain template syntax', () => {
	const message = defineMessages({ moved: { en: 'Moved {item} to {place}', zh: '已在{place}中放入{item}' } });
	const values = { item: '{place}', place: 'A' };
	setLocale('en');
	expect(message('moved', values)).toBe('Moved {place} to A');
	setLocale('zh');
	expect(message('moved', values)).toBe('已在A中放入{place}');
});
if (false) {
	// @ts-expect-error both languages must supply the same placeholders
	defineMessages({ missing: { en: 'From {start}', zh: '开始' } });
	// @ts-expect-error the reverse direction must also be checked
	defineMessages({ extra: { en: 'Start', zh: '从{start}开始' } });
	// @ts-expect-error every key needs both languages
	defineMessages({ englishOnly: { en: 'English' } });
	// @ts-expect-error callers must pass the named values
	defineMessages({ count: { en: 'Count: {n}', zh: '共 {n} 项' } })('count');
}

it('stress tests short words and keeps parameters intact during expansion', () => {
	expect(pseudoLocalize('Notes').length).toBeGreaterThanOrEqual(10);
	expect(pseudoLocalize('Delete {file}?')).toContain('{file}');
	expect(pseudoLocalize('TrueSpace')).toBe('TrueSpace');
});
