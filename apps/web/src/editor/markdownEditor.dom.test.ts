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

it('uses labelled checkboxes in place of task bullets, preserves numbers and updates the right source range', () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
	const parent = document.body.appendChild(document.createElement('div'));
	const source = 'Plan\n\n- [ ] Review plans\n  - [x] Nested item\n- Regular item\n\n1. [ ] Call team';
	view = createMarkdownLivePreview(parent, source, { onChange: vi.fn() });
	const tasks = () => [...parent.querySelectorAll<HTMLInputElement>('.cm-task-checkbox')];
	expect(tasks().map((el) => el.getAttribute('aria-label'))).toEqual(['Review plans', 'Nested item', 'Call team']);
	expect(parent.querySelectorAll('.cm-live-bullet')).toHaveLength(1);
	expect(parent.querySelector('.cm-live-list-marker:not(.cm-live-bullet)')?.textContent).toBe('1.');
	const first = tasks()[0];
	first.focus();
	first.click();
	expect(view.state.doc.toString()).toBe(source.replace('[ ] Review', '[x] Review'));
	expect(document.activeElement).toBe(first);
	expect(tasks()[0].checked).toBe(true);
	first.click();
	expect(view.state.doc.toString()).toBe(source);
	view.dispatch({ changes: { from: 0, insert: 'Daily ' } });
	tasks()[1].click();
	expect(view.state.doc.toString()).toBe('Daily ' + source.replace('[x] Nested', '[ ] Nested'));
	setMarkdownEditorViewOptions(view, { livePreview: false, showLineNumbers: false });
	expect(tasks()).toHaveLength(0);
});
