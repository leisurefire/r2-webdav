import { defaultKeymap, deleteCharBackward, deleteCharForward, history, historyKeymap } from '@codemirror/commands';
import { deleteMarkupBackward, insertNewlineContinueMarkup, markdown } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';
import { aiReviewField } from './markdownAiReview';
import { markdownClipboardExtensions, type MarkdownClipboardOptions } from './markdownClipboardController';
import { parsedDeleteRange, type DeleteDirection } from './markdownDeletion';
import { livePreviewField } from './markdownDecorations';
import { continueStructuredMarkdownLine, indentStructuredMarkdownLine, toggleMarkdownWrap } from './markdownEditing';
import { editorHighlightField, editorHighlightPointerHandler } from './editorHighlights';
import { collectLiveMarkdownHeadings, type PositionedMarkdownHeading } from './markdownLiveHeadings';
import { livePreviewMouseSelectionStyle } from './markdownPointer';
import { markdownSearchExtensions } from './markdownSearch';

export const markdownLanguageSupport = markdown({ extensions: GFM, addKeymap: false });

// Keep the reset with CodeMirror's defaults so rule ordering removes its heading underline.
export const markdownLivePreviewHighlightStyle = HighlightStyle.define([
	...defaultHighlightStyle.specs,
	{ tag: tags.heading, textDecoration: 'none', fontWeight: 'bold' },
]);

export type MarkdownLivePreviewOptions = MarkdownClipboardOptions & {
	onChange: (value: string, immediate: boolean) => void;
	onHeadingsChange?: (headings: PositionedMarkdownHeading[]) => void;
	locale?: 'zh' | 'en';
	livePreview?: boolean;
	showLineNumbers?: boolean;
};

export type MarkdownEditorViewOptions = Pick<MarkdownLivePreviewOptions, 'livePreview' | 'showLineNumbers'>;

const livePreviewCompartment = new Compartment();
const lineNumbersCompartment = new Compartment();

function syncEditorModeClasses(view: EditorView, options: MarkdownEditorViewOptions): void {
	const livePreview = options.livePreview !== false;
	view.dom.classList.toggle('cm-live-preview-mode', livePreview);
	view.dom.classList.toggle('cm-source-mode', !livePreview);
	view.dom.classList.toggle('cm-with-line-numbers', options.showLineNumbers === true);
}

/** Reconfigure presentation-only editor options without rebuilding the document or losing undo history. */
export function setMarkdownEditorViewOptions(view: EditorView, options: MarkdownEditorViewOptions): void {
	view.dispatch({
		effects: [
			livePreviewCompartment.reconfigure(options.livePreview === false ? [] : livePreviewField),
			lineNumbersCompartment.reconfigure(options.showLineNumbers ? lineNumbers() : []),
		],
	});
	syncEditorModeClasses(view, options);
}

function parsedDelete(direction: DeleteDirection) {
	return (view: EditorView): boolean => {
		const range = parsedDeleteRange(view.state, direction);
		if (!range) return direction === 'backward' ? deleteCharBackward(view) : deleteCharForward(view);
		view.dispatch({
			changes: range,
			annotations: Transaction.userEvent.of(direction === 'backward' ? 'delete.backward' : 'delete.forward'),
		});
		return true;
	};
}

function editorKeymap() {
	return keymap.of([
		// Preserve CodeMirror's Markdown behavior explicitly, then fall back to
		// the live-preview-aware commands for widgets and custom dialect syntax.
		{ key: 'Backspace', run: deleteMarkupBackward },
		{ key: 'Backspace', run: parsedDelete('backward') },
		{ key: 'Delete', run: parsedDelete('forward') },
		{ key: 'Enter', run: insertNewlineContinueMarkup },
		{ key: 'Enter', run: continueStructuredMarkdownLine },
		{ key: 'Tab', run: (view) => indentStructuredMarkdownLine(view, 'indent') },
		{ key: 'Shift-Tab', run: (view) => indentStructuredMarkdownLine(view, 'outdent') },
		{ key: 'Mod-b', run: (view) => toggleMarkdownWrap(view, '**') },
		{ key: 'Mod-i', run: (view) => toggleMarkdownWrap(view, '*') },
		{ key: 'Mod-Shift-s', run: (view) => toggleMarkdownWrap(view, '~~') },
		{ key: 'Mod-`', run: (view) => toggleMarkdownWrap(view, '`') },
		...defaultKeymap,
		...historyKeymap,
	]);
}

function editorTheme(darkMode: boolean) {
	return EditorView.theme(
		{
			'&': { height: '100%' },
			'.cm-scroller': { overflow: 'auto', fontFamily: 'inherit' },
			'.cm-content': {
				padding: '22px 24px',
				minHeight: '100%',
				lineHeight: '1.75',
				caretColor: 'var(--input-caret)',
			},
			'.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--input-caret) !important' },
		},
		{ dark: darkMode },
	);
}

export function createMarkdownLivePreview(
	parent: HTMLElement,
	value: string,
	options: MarkdownLivePreviewOptions,
): EditorView {
	const state = EditorState.create({
		doc: value,
		extensions: [
			markdownLanguageSupport,
			syntaxHighlighting(markdownLivePreviewHighlightStyle),
			markdownSearchExtensions(options.locale ?? 'zh'),
			livePreviewCompartment.of(options.livePreview === false ? [] : livePreviewField),
			editorHighlightField,
			aiReviewField,
			editorHighlightPointerHandler,
			EditorView.mouseSelectionStyle.of(livePreviewMouseSelectionStyle),
			history(),
			editorKeymap(),
			...markdownClipboardExtensions(options),
			lineNumbersCompartment.of(options.showLineNumbers ? lineNumbers() : []),
			EditorView.lineWrapping,
			editorTheme(window.matchMedia('(prefers-color-scheme: dark)').matches),
			EditorView.updateListener.of((update) => {
				if (update.docChanged) {
					const immediate = update.transactions.some(
						(transaction) => transaction.isUserEvent('input.paste') || transaction.isUserEvent('delete.cut'),
					);
					options.onChange(update.state.doc.toString(), immediate);
				}
				// Background parsing of long documents can discover headings without a text edit.
				if (update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
					options.onHeadingsChange?.(collectLiveMarkdownHeadings(update.state));
				}
			}),
		],
	});
	const view = new EditorView({ state, parent });
	syncEditorModeClasses(view, options);
	queueMicrotask(() => {
		if (view.dom.isConnected) options.onHeadingsChange?.(collectLiveMarkdownHeadings(view.state));
	});
	return view;
}
