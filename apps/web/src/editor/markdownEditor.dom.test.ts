/** @vitest-environment jsdom */

import { undoDepth } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { afterEach, expect, it, vi } from 'vitest';
import { livePreviewField } from './markdownDecorations';
import { createMarkdownLivePreview, setMarkdownEditorViewOptions } from './markdownEditor';

let view: EditorView | undefined;

afterEach(() => {
	view?.destroy();
	view = undefined;
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

it('switches source/live preview and line numbers without losing document history', () => {
	vi.stubGlobal('matchMedia', () => ({
		matches: false,
		media: '',
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	}));
	const parent = document.body.appendChild(document.createElement('div'));
	view = createMarkdownLivePreview(parent, '**bold**', {
		livePreview: false,
		showLineNumbers: false,
		onChange: vi.fn(),
	});

	expect(view.dom.classList.contains('cm-source-mode')).toBe(true);
	expect(view.state.field(livePreviewField, false)).toBeUndefined();
	expect(view.dom.querySelector('.cm-lineNumbers')).toBeNull();

	view.dispatch({ changes: { from: view.state.doc.length, insert: ' text' }, userEvent: 'input.type' });
	expect(undoDepth(view.state)).toBe(1);
	setMarkdownEditorViewOptions(view, { livePreview: true, showLineNumbers: true });

	expect(view.dom.classList.contains('cm-live-preview-mode')).toBe(true);
	expect(view.state.field(livePreviewField, false)).toBeDefined();
	expect(view.dom.querySelector('.cm-lineNumbers')).not.toBeNull();
	expect(view.state.doc.toString()).toBe('**bold** text');
	expect(undoDepth(view.state)).toBe(1);
});

it('emits a note-navigation event for cross-note wiki links', () => {
	vi.stubGlobal('matchMedia', () => ({
		matches: false,
		media: '',
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	}));
	const parent = document.body.appendChild(document.createElement('div'));
	const opened = vi.fn();
	parent.addEventListener('truespace:open-wikilink', opened);
	view = createMarkdownLivePreview(parent, '[[Other note#Details]]', { onChange: vi.fn() });

	view.dom.querySelector<HTMLAnchorElement>('[data-wiki-target]')!.click();

	expect(opened).toHaveBeenCalledOnce();
	expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({ target: 'Other note#Details' });
});
