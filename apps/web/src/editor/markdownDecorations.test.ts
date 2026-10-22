import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import {
	buildLivePreviewDecorations,
	collectInlineFormatBlocks,
	collectUncoveredQuoteBlocks,
	selectionTouchesRange,
} from './markdownDecorations';
import { markdownLanguageSupport } from './markdownEditor';

function state(doc: string, anchor = 0): EditorState {
	const editor = EditorState.create({ doc, selection: { anchor }, extensions: [markdownLanguageSupport] });
	// Initial parsing has a 20 ms budget. Finish it before asserting whole-document ranges.
	expect(ensureSyntaxTree(editor, doc.length, 1_000)).not.toBeNull();
	return editor.update({}).state;
}

describe('markdown decoration ranges', () => {
	it('keeps only the outer range for nested inline syntax', () => {
		const source = 'before **outer *inner* text** after';
		const blocks = collectInlineFormatBlocks(state(source), []);
		expect(blocks.map(({ from, to, kind }) => ({ source: source.slice(from, to), kind }))).toEqual([
			{ source: '**outer *inner* text**', kind: 'format' },
		]);
	});

	it('does not collect inline ranges owned by a structural widget', () => {
		const source = '| Name | Value |\n| --- | --- |\n| **A** | 1 |';
		expect(collectInlineFormatBlocks(state(source), [{ from: 0, to: source.length, kind: 'table' }])).toEqual([]);
	});

	it('treats an empty cursor on either range boundary as touching the range', () => {
		const source = '**bold**';
		expect(selectionTouchesRange(state(source, 0), 0, source.length)).toBe(true);
		expect(selectionTouchesRange(state(source, source.length), 0, source.length)).toBe(true);
	});

	it('indexes structural ranges while filtering a large set of blockquotes', () => {
		const lines = Array.from({ length: 100 }, (_, index) => `> quote ${index}`);
		const source = lines.join('\n\n');
		const structural = [];
		let offset = 0;
		for (let index = 0; index < lines.length; index += 1) {
			if (index % 2 === 0) structural.push({ from: offset, to: offset + lines[index]!.length, kind: 'fence' as const });
			offset += lines[index]!.length + 2;
		}
		const quotes = collectUncoveredQuoteBlocks(state(source), structural);
		expect(quotes).toHaveLength(50);
		expect(source.slice(quotes[0]!.from, quotes[0]!.to)).toContain('quote 1');
	});

	it('keeps task marker offsets correct with linear line iteration', () => {
		const source = 'plain\n- [ ] first\n  - [x] second\n1. [X] third\n';
		const decorations = buildLivePreviewDecorations(state(source));
		const replacedMarkers: string[] = [];
		decorations.between(0, source.length, (from, to, value) => {
			if (value.spec.widget?.constructor?.name === 'CheckboxWidget') replacedMarkers.push(source.slice(from, to));
		});
		expect(replacedMarkers).toEqual(['[ ]', '[x]', '[X]']);
	});
});
