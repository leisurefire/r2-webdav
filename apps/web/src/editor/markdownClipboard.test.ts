/** @vitest-environment jsdom */

import { describe, expect, it } from 'vitest';
import { htmlClipboardText, markdownImageAlt, MAX_CLIPBOARD_HTML_CHARACTERS } from './markdownClipboardController';
import { normalizeClipboardText, prepareClipboardText, readClipboardText } from './markdownClipboard';

describe('Markdown clipboard text', () => {
	it('prefers plain text and normalizes Windows line endings', () => {
		const values: Record<string, string> = {
			'text/plain': '# Plain\r\n\r\nBody',
			'text/markdown': '# Markdown',
		};
		expect(readClipboardText((type) => values[type] ?? '')).toBe('# Plain\n\nBody');
	});

	it('uses Markdown clipboard MIME types when plain text is unavailable', () => {
		const markdown = new Map([['text/markdown', '- [x] pasted']]);
		expect(readClipboardText((type) => markdown.get(type) ?? '')).toBe('- [x] pasted');

		const legacyMarkdown = new Map([['text/x-markdown', '**legacy**']]);
		expect(readClipboardText((type) => legacyMarkdown.get(type) ?? '')).toBe('**legacy**');
	});

	it('normalizes lone carriage returns', () => {
		expect(normalizeClipboardText('one\rtwo')).toBe('one\ntwo');
	});

	it('extracts inert HTML text with block and break semantics', () => {
		delete (window as Window & { clipboardPwned?: boolean }).clipboardPwned;
		const value = htmlClipboardText(
			'<p>First<br>second</p><div>third<img src="https://invalid.example/track" onerror="window.clipboardPwned=true"></div><script>window.clipboardPwned=true</script>',
		);
		expect(value).toBe('First\nsecond\nthird');
		expect((window as Window & { clipboardPwned?: boolean }).clipboardPwned).toBeUndefined();
		expect(document.querySelector('img, script')).toBeNull();
	});

	it('keeps untrusted image file names inside the Markdown alt boundary', () => {
		expect(markdownImageAlt('x\\[bad]\r\n# injected\u0000.png')).toBe('x\\\\\\[bad\\] # injected.png');
		expect(markdownImageAlt('')).toBe('image');
	});

	it('bounds oversized HTML and walks deeply nested markup without recursion', () => {
		expect(htmlClipboardText('x'.repeat(MAX_CLIPBOARD_HTML_CHARACTERS + 1))).toBe('');
		const depth = 400;
		const deeplyNested = `${'<span>'.repeat(depth)}safe${'</span>'.repeat(depth)}`;
		expect(htmlClipboardText(deeplyNested)).toBe('safe');
		expect(htmlClipboardText(`${'<span>'.repeat(1_000)}unsafe${'</span>'.repeat(1_000)}`)).toBe('');
	});

	it('normalizes multiline LaTeX display delimiters', () => {
		const input = ['\\[', '\\begin{aligned}', 'x &= 1 \\\\', 'y &= 2', '\\end{aligned}', '\\]'].join('\r\n');
		const expected = ['$$', '\\begin{aligned}', 'x &= 1 \\\\', 'y &= 2', '\\end{aligned}', '$$', ''].join('\n');
		expect(prepareClipboardText(input)).toBe(expected);
	});

	it('keeps display delimiter examples inside fenced code unchanged', () => {
		expect(prepareClipboardText('```latex\n\\[\nx + y\n\\]\n```')).toBe('```latex\n\\[\nx + y\n\\]\n```');
	});

	it('separates a pasted display formula from adjacent line content', () => {
		expect(prepareClipboardText('$$\nx + y\n$$', 'x', 'y')).toBe('\n$$\nx + y\n$$\n');
		expect(prepareClipboardText('$$\nx + y\n$$', '\n', '\n')).toBe('$$\nx + y\n$$');
		expect(prepareClipboardText('$$\nx + y\n$$')).toBe('$$\nx + y\n$$\n');
	});
});
