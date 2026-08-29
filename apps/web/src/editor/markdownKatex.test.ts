/** @vitest-environment jsdom */

import { describe, expect, it } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { renderMarkdownKatexToElement } from './markdownKatex';
import { parseMarkdownBlocks, parseMarkdownInline, renderMarkdownInline } from './markdownRenderer';
import { BlockWidget, InlineMathWidget } from './markdownWidgets';

describe('KaTeX 0.18 Markdown integration', () => {
	it('preserves inline, compact display, and fenced display math syntax', () => {
		const inline = parseMarkdownInline('before $x^2$ after');
		const compactDisplay = parseMarkdownInline('before $$x^2$$ after');
		const fencedDisplay = parseMarkdownBlocks('$$\n\\frac{a}{b}\n$$');

		expect(inline).toContain('class="katex"');
		expect(inline).not.toContain('class="katex-display"');
		expect(compactDisplay).toContain('class="katex-display"');
		expect(fencedDisplay).toContain('class="katex-display"');
	});

	it('keeps escaped delimiters and invalid formulas non-destructive', () => {
		expect(parseMarkdownInline(String.raw`price \$10 and $x$`)).toContain('price $10 and ');
		expect(parseMarkdownInline(String.raw`$\notARealCommand{$`)).toContain('katex-error');
	});

	it('retains accessible MathML alongside the visual HTML output', () => {
		const container = document.createElement('div');
		container.innerHTML = renderMarkdownInline(String.raw`$a^2+b^2=c^2$`);
		expect(container.querySelector('.katex-mathml math')).not.toBeNull();
		expect(container.querySelector('.katex-html')?.getAttribute('aria-hidden')).toBe('true');
	});

	it('does not trust URL or HTML commands in direct live-preview rendering', () => {
		const node = document.createElement('span');
		renderMarkdownKatexToElement(String.raw`\href{javascript:alert(1)}{bad}`, node, false);
		expect(node.querySelector('a')).toBeNull();
		expect(node.textContent).toContain(String.raw`\href`);
	});

	it('keeps live-preview widgets bound to the stable KaTeX root', () => {
		const inline = new InlineMathWidget('x^2', 0, 5).toDOM();
		const source = '$$\n\\frac{a}{b}\n$$';
		const block = new BlockWidget({ kind: 'math', from: 0, to: source.length }, source).toDOM({} as EditorView);

		expect(inline.querySelector('.katex')).not.toBeNull();
		expect(block.querySelector<HTMLElement>('.katex')?.dataset.sourceMode).toBe('geometry');
	});
});
