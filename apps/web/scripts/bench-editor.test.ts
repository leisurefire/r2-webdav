import { performance } from 'node:perf_hooks';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { buildLivePreviewDecorations, livePreviewField } from '../src/editor/markdownDecorations';
import { markdownLanguageSupport } from '../src/editor/markdownEditor';

const documentSource = Array.from(
	{ length: 800 },
	(_, index) => `## Section ${index}

Plain paragraph ${index} with **bold text**, [a link](https://example.com/${index}), and $x_${index}^2$.

| Name | Value |
| --- | ---: |
| item | ${index} |`,
).join('\n\n');

function editorState(source = documentSource): EditorState {
	return EditorState.create({ doc: source, extensions: [markdownLanguageSupport, livePreviewField] });
}

function measure(label: string, iterations: number, run: (index: number) => unknown): number {
	for (let index = 0; index < Math.min(iterations, 5); index += 1) run(index);
	const start = performance.now();
	let result: unknown;
	for (let index = 0; index < iterations; index += 1) result = run(index);
	const elapsed = performance.now() - start;
	if (result === undefined) throw new Error(`${label} did not produce a result`);
	const milliseconds = elapsed / iterations;
	console.log(`${label}: ${milliseconds.toFixed(3)} ms/op (${iterations} iterations)`);
	return milliseconds;
}

describe.skipIf(import.meta.env.MODE !== 'benchmark')(
	`Markdown live preview benchmark (${Math.round(documentSource.length / 1024)} KiB)`,
	() => {
		it('measures initial render, selection reuse, and an incremental edit', () => {
			const initial = editorState();
			const plainTextPosition = documentSource.indexOf('Plain paragraph') + 5;
			const editPosition = Math.floor(documentSource.length / 2);
			const initialAtPlainText = initial.update({ selection: { anchor: plainTextPosition } }).state;
			const initialDecorations = initialAtPlainText.field(livePreviewField);

			const initialRender = measure('initial analysis and decorations', 50, () => editorState());
			const forcedDecorationRebuild = measure('forced full decoration rebuild', 100, () =>
				buildLivePreviewDecorations(initialAtPlainText),
			);
			const selectionMove = measure('selection move outside syntax', 5_000, (index) => {
				const moved = initialAtPlainText.update({ selection: { anchor: plainTextPosition + (index % 4) } }).state;
				if (moved.field(livePreviewField) !== initialDecorations) throw new Error('decorations were rebuilt');
				return moved;
			});
			const syntaxPosition = documentSource.indexOf('**bold') + 3;
			const enterFormat = measure('selection entering bold text', 100, () =>
				initialAtPlainText.update({ selection: { anchor: syntaxPosition } }).state.field(livePreviewField),
			);
			const documentEdit = measure('single-character document edit', 50, () =>
				initial.update({ changes: { from: editPosition, insert: 'x' } }).state.field(livePreviewField),
			);

			expect(selectionMove).toBeLessThan(initialRender);
			expect(selectionMove).toBeLessThan(forcedDecorationRebuild);
			expect(initialRender).toBeGreaterThan(0);
			expect(enterFormat).toBeGreaterThan(0);
			expect(documentEdit).toBeGreaterThan(0);
		});
	},
);
