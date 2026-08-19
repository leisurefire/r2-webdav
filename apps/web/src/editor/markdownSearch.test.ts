/** @vitest-environment jsdom */

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { markdownSearchExtensions, openMarkdownSearch } from './markdownSearch';

let activeView: EditorView | undefined;

afterEach(() => {
	activeView?.destroy();
	activeView = undefined;
	document.body.replaceChildren();
});

function editor(doc: string, locale: 'zh' | 'en' = 'zh'): EditorView {
	const parent = document.body.appendChild(document.createElement('div'));
	activeView = new EditorView({
		parent,
		state: EditorState.create({ doc, extensions: [markdownSearchExtensions(locale)] }),
	});
	return activeView;
}

describe('note content search', () => {
	it('captures Ctrl+F and opens an in-editor search panel with localized controls', () => {
		const view = editor('第一段\n第二段');
		view.focus();
		const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
		view.contentDOM.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(true);
		const input = view.dom.querySelector<HTMLInputElement>('.note-search-field input');
		expect(input?.placeholder).toBe('查找正文…');
		expect(document.activeElement).toBe(input);
		expect(view.dom.querySelectorAll('.note-search-action svg')).toHaveLength(5);
		const actions = view.dom.querySelectorAll<HTMLButtonElement>('.note-search-action');
		expect(actions[0].disabled).toBe(true);
		expect(actions[0].getAttribute('aria-keyshortcuts')).toBe('Shift+Enter');
		expect(actions[1].getAttribute('aria-keyshortcuts')).toBe('Enter');
		expect(actions[4].getAttribute('aria-keyshortcuts')).toBe('Escape');
	});

	it('selects a nearby match and reports the current result count', () => {
		const view = editor('alpha beta\nalpha beta', 'en');
		openMarkdownSearch(view);
		const input = view.dom.querySelector<HTMLInputElement>('.note-search-field input')!;
		input.value = 'beta';
		input.dispatchEvent(new Event('input', { bubbles: true }));

		expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('beta');
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('1 / 2');
		expect(view.dom.querySelector<HTMLButtonElement>('.note-search-action')?.disabled).toBe(false);

		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		expect(view.state.selection.main.from).toBe('alpha beta\nalpha '.length);
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('2 / 2');
	});

	it('tracks the nearest match when the caret moves through the note', () => {
		const view = editor('alpha beta\nalpha beta tail', 'en');
		openMarkdownSearch(view);
		const input = view.dom.querySelector<HTMLInputElement>('.note-search-field input')!;
		input.value = 'beta';
		input.dispatchEvent(new Event('input', { bubbles: true }));

		view.dispatch({ selection: { anchor: 'alpha beta\n'.length } });
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('2 / 2');

		view.dispatch({ selection: { anchor: view.state.doc.length } });
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('1 / 2');
	});

	it('supports literal, case-sensitive, and whole-word searches', () => {
		const view = editor('Cat cat catalog \\n');
		openMarkdownSearch(view);
		const input = view.dom.querySelector<HTMLInputElement>('.note-search-field input')!;
		input.value = 'cat';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('1 / 3');

		const toggles = view.dom.querySelectorAll<HTMLButtonElement>('.note-search-toggle');
		toggles[0].click();
		toggles[1].click();
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('1 / 1');

		toggles[1].click();
		input.value = '\\n';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(view.dom.querySelector('.note-search-count')?.textContent).toBe('1 / 1');
	});
});
