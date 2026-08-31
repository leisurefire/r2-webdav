/** @vitest-environment jsdom */

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markdownSearchExtensions, openMarkdownSearch } from './markdownSearch';

let activeView: EditorView | undefined;

afterEach(() => {
	activeView?.destroy();
	activeView = undefined;
	document.body.replaceChildren();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

function editor(doc: string, locale: 'zh' | 'en' = 'zh'): EditorView {
	const parent = document.body.appendChild(document.createElement('div'));
	activeView = new EditorView({
		parent,
		state: EditorState.create({ doc, extensions: [markdownSearchExtensions(locale)] }),
	});
	return activeView;
}

function editorWithToolbar(doc: string): { view: EditorView; trigger: HTMLButtonElement } {
	const root = document.createElement('section');
	root.className = 'note-editor';
	root.dataset.noteEditorId = 'note-1';
	const trigger = document.createElement('button');
	trigger.type = 'button';
	trigger.dataset.noteFind = '';
	const parent = document.createElement('div');
	parent.className = 'note-source';
	root.append(trigger, parent);
	document.body.append(root);
	activeView = new EditorView({
		parent,
		state: EditorState.create({ doc, extensions: [markdownSearchExtensions('zh')] }),
	});
	return { view: activeView, trigger };
}

function viewport(mobile: boolean): void {
	vi.stubGlobal('matchMedia', () => ({
		matches: mobile,
		media: '',
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	}));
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

	it('portals toolbar search into an anchored desktop dropdown', () => {
		viewport(false);
		const { view, trigger } = editorWithToolbar('第一段\n第二段');

		openMarkdownSearch(view);

		const dropdown = document.querySelector<HTMLElement>('.note-content-search-dropdown');
		expect(dropdown).not.toBeNull();
		expect(view.dom.querySelector('.note-search-form')).toBeNull();
		expect(trigger.getAttribute('aria-expanded')).toBe('true');
		const input = dropdown!.querySelector<HTMLInputElement>('.note-search-field input')!;
		input.value = '第二';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(dropdown!.querySelector('.note-search-count')?.textContent).toBe('1 / 1');
		expect(view.dom.querySelector('.note-search-form')).toBeNull();
		dropdown!.querySelector<HTMLButtonElement>('.note-search-close')!.click();
		expect(document.querySelector('.note-content-search-dropdown')).toBeNull();
		expect(trigger.getAttribute('aria-expanded')).toBe('false');
	});

	it('portals toolbar search into a modal popup on mobile', () => {
		viewport(true);
		Object.defineProperties(HTMLDialogElement.prototype, {
			showModal: {
				configurable: true,
				value(this: HTMLDialogElement) {
					this.setAttribute('open', '');
				},
			},
			close: {
				configurable: true,
				value(this: HTMLDialogElement) {
					this.removeAttribute('open');
				},
			},
		});
		const { view, trigger } = editorWithToolbar('第一段\n第二段');

		openMarkdownSearch(view);

		const popup = document.querySelector<HTMLDialogElement>('.note-search-popup');
		expect(popup?.open).toBe(true);
		expect(popup?.querySelector('.note-search-popup-panel')).not.toBeNull();
		expect(document.querySelector('.note-content-search-dropdown')).toBeNull();
		expect(trigger.getAttribute('aria-expanded')).toBe('true');
	});
});
