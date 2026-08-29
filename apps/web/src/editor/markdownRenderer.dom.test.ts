/** @vitest-environment jsdom */

import { describe, expect, it } from 'vitest';
import {
	renderMarkdown,
	renderMarkdownDocument,
	renderMarkdownFragment,
	renderMarkdownInline,
	renderMarkdownInlineFragment,
	renderResolvedMarkdownLink,
	renderResolvedMarkdownLinkFragment,
} from './markdownRenderer';

function fragmentHtml(fragment: DocumentFragment): string {
	const container = document.createElement('div');
	container.append(fragment);
	return container.innerHTML;
}

describe('sanitized Markdown DOM rendering', () => {
	it('keeps string and fragment rendering byte-for-byte equivalent', () => {
		const source = `---
status: draft
---
# Release notes

> [!tip] Read this
> **Bold** with $x^2$ and [[Guide|docs]].`;
		expect(fragmentHtml(renderMarkdownFragment(source))).toBe(renderMarkdown(source));
		expect(fragmentHtml(renderMarkdownInlineFragment('**bold** $x^2$'))).toBe(renderMarkdownInline('**bold** $x^2$'));
		expect(fragmentHtml(renderResolvedMarkdownLinkFragment('docs', 'https://example.com', 'Docs'))).toBe(
			renderResolvedMarkdownLink('docs', 'https://example.com', 'Docs'),
		);
	});

	it('removes executable markup and unsafe link destinations', () => {
		const rendered = renderMarkdown(
			'<script>window.pwned = true</script><img src="x" onerror="window.pwned = true"> [bad](javascript:alert(1))',
		);
		const container = document.createElement('div');
		container.innerHTML = rendered;
		expect(container.querySelector('script')).toBeNull();
		const image = container.querySelector('img');
		expect(image?.hasAttribute('onerror')).toBe(false);
		expect(image?.getAttribute('loading')).toBe('lazy');
		expect(image?.getAttribute('decoding')).toBe('async');
		expect(image?.getAttribute('referrerpolicy')).toBe('no-referrer');
		expect(
			[...container.querySelectorAll<HTMLAnchorElement>('a[href]')].some((anchor) =>
				anchor.getAttribute('href')?.toLowerCase().startsWith('javascript:'),
			),
		).toBe(false);
		expect(rendered).toContain('<img src="x"');
	});

	it('removes interactive forms and raw full-screen presentation styles', () => {
		const rendered = renderMarkdown(
			'<form action="/api/v1/auth/logout"><input autofocus><button formaction="/api/v1/fs">Submit</button></form><div style="position:fixed;inset:0;z-index:999999">cover</div>',
		);
		const container = document.createElement('div');
		container.innerHTML = rendered;
		expect(container.querySelector('form, input, button')).toBeNull();
		expect(container.textContent).toContain('cover');
		expect(container.querySelector('[style]')).toBeNull();
	});

	it('preserves headings, callouts, frontmatter, and KaTeX output', () => {
		const rendered = renderMarkdownDocument(`---
owner: team
---
## Plan

> [!note] Context
> Formula: $a+b$`);
		expect(rendered.headings).toEqual([{ id: 'plan', level: 2, text: 'Plan' }]);
		expect(rendered.html).toContain('class="markdown-frontmatter"');
		expect(rendered.html).toContain('class="markdown-callout markdown-callout-note"');
		expect(rendered.html).toContain('class="katex"');
		expect(rendered.html).toContain('style=');
	});
});
