import katex, { type KatexOptions } from 'katex';
import type { MarkedExtension, Token, TokenizerAndRendererExtension } from 'marked';

type MarkdownMathToken = Token & {
	type: 'inlineKatex' | 'blockKatex';
	raw: string;
	text: string;
	displayMode: boolean;
};

// Keep the delimiter behavior of marked-katex-extension 5.1.10 (MIT) while
// integrating KaTeX directly so its release cycle is no longer peer-blocked.
const INLINE_MATH_RULE = /^(\${1,2})(?!\$)((?:\\.|[^\\\n])*?(?:\\.|[^\\\n\$]))\1/;
const BLOCK_MATH_RULE = /^(\${1,2})\n((?:\\[^]|[^\\])+?)\n\1(?:\n|$)/;

const MARKDOWN_KATEX_OPTIONS = Object.freeze({
	throwOnError: false,
	strict: 'warn',
	trust: false,
	output: 'htmlAndMathml',
} satisfies KatexOptions);

function optionsFor(displayMode: boolean): KatexOptions {
	return { ...MARKDOWN_KATEX_OPTIONS, displayMode };
}

export function renderMarkdownKatex(expression: string, displayMode: boolean): string {
	return katex.renderToString(expression, optionsFor(displayMode));
}

export function renderMarkdownKatexToElement(expression: string, element: HTMLElement, displayMode: boolean): void {
	katex.render(expression, element, optionsFor(displayMode));
}

function inlineMathStart(source: string): number | undefined {
	let offset = 0;
	while (offset < source.length) {
		const index = source.indexOf('$', offset);
		if (index < 0) return undefined;
		if (INLINE_MATH_RULE.test(source.slice(index))) return index;
		offset = index + 1;
		while (source[offset] === '$') offset += 1;
	}
	return undefined;
}

function inlineMathExtension(): TokenizerAndRendererExtension {
	return {
		name: 'inlineKatex',
		level: 'inline',
		start: inlineMathStart,
		tokenizer(source) {
			const match = INLINE_MATH_RULE.exec(source);
			if (!match) return undefined;
			return {
				type: 'inlineKatex',
				raw: match[0],
				text: match[2].trim(),
				displayMode: match[1].length === 2,
			};
		},
		renderer(token) {
			const math = token as MarkdownMathToken;
			return renderMarkdownKatex(math.text, math.displayMode);
		},
	};
}

function blockMathExtension(): TokenizerAndRendererExtension {
	return {
		name: 'blockKatex',
		level: 'block',
		tokenizer(source) {
			const match = BLOCK_MATH_RULE.exec(source);
			if (!match) return undefined;
			return {
				type: 'blockKatex',
				raw: match[0],
				text: match[2].trim(),
				displayMode: match[1].length === 2,
			};
		},
		renderer(token) {
			const math = token as MarkdownMathToken;
			return `${renderMarkdownKatex(math.text, math.displayMode)}\n`;
		},
	};
}

export function markdownKatexExtension(): MarkedExtension {
	return { extensions: [inlineMathExtension(), blockMathExtension()] };
}
