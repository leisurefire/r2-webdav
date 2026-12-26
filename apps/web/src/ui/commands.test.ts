/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';

afterEach(() => {
	document.body.replaceChildren();
	setLocale('en');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('recent command persistence', () => {
	it('rejects malformed, over-count, and invalid command identifiers', async () => {
		const { normalizeRecentCommands } = await import('./commands');
		expect(normalizeRecentCommands(['notes.create', 'calendar.today'])).toEqual(['notes.create', 'calendar.today']);
		expect(normalizeRecentCommands(Array(9).fill('notes.create'))).toBeNull();
		expect(normalizeRecentCommands(['notes.create', 'bad\ncommand'])).toBeNull();
		expect(normalizeRecentCommands({ 0: 'notes.create' })).toBeNull();
	});
});

it('updates newly inserted command controls without rescanning on editor text changes', async () => {
	document.body.innerHTML =
		'<main><div class="cm-content"></div><button data-command-id="global.settings"></button></main>';
	const frames: FrameRequestCallback[] = [];
	vi.stubGlobal(
		'requestAnimationFrame',
		vi.fn((callback: FrameRequestCallback) => frames.push(callback)),
	);
	vi.stubGlobal('cancelAnimationFrame', vi.fn());
	const { installCommandHintSync } = await import('./commands');
	const stop = installCommandHintSync();
	try {
		expect(document.querySelector('button')?.getAttribute('aria-keyshortcuts')).toBeTruthy();
		document.querySelector('.cm-content')!.append(document.createElement('span'));
		await Promise.resolve();
		expect(frames).toHaveLength(0);
		const button = document.createElement('button');
		button.dataset.commandId = 'global.palette';
		button.innerHTML = '<kbd aria-hidden="true"></kbd>';
		document.querySelector('main')!.append(button);
		await Promise.resolve();
		expect(frames).toHaveLength(1);
		frames[0](0);
		expect(button.getAttribute('aria-keyshortcuts')).toBeTruthy();
		expect(button.querySelector('kbd')?.textContent).toMatch(/^(Ctrl|Cmd)\+K$/);
	} finally {
		stop();
	}
});

it('does not fall back to a background note editor while the active editor loads', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
	});
	document.body.innerHTML = `<div id="app"></div><main class="app-shell" data-page="notes">
		<section class="note-editor-desktop" data-note-editor-id="desktop">
			<div class="note-source"><div class="cm-editor"></div></div>
		</section>
		<dialog open>
			<section data-note-editor-id="mobile"><div class="note-source" aria-busy="true"></div></section>
		</dialog>
	</main>`;
	const { isActiveNoteEditorReady } = await import('./commands');
	expect(isActiveNoteEditorReady()).toBe(false);

	const mountedEditor = document.createElement('div');
	mountedEditor.classList.add('cm-editor');
	document.querySelector('dialog .note-source')?.append(mountedEditor);
	expect(isActiveNoteEditorReady()).toBe(true);
});

it('exposes and updates the command palette combobox active descendant', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value() {
			this.setAttribute('open', '');
		},
	});
	Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
		configurable: true,
		value: vi.fn(),
	});
	document.body.innerHTML = '<main class="app-shell" data-page="files"></main>';
	const { openCommandPalette } = await import('./commands');

	openCommandPalette();
	const dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	const input = dialog.querySelector<HTMLInputElement>('[role="combobox"]')!;
	const listbox = dialog.querySelector<HTMLElement>('[role="listbox"]')!;
	const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];

	expect(input.getAttribute('aria-autocomplete')).toBe('list');
	expect(input.getAttribute('aria-controls')).toBe(listbox.id);
	expect(input.getAttribute('aria-expanded')).toBe('true');
	expect(options.length).toBeGreaterThan(1);
	expect(options.every((option) => Boolean(option.id) && option.tabIndex === -1)).toBe(true);
	expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
	expect(document.activeElement).toBe(input);

	input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
	expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
	expect(options[0].getAttribute('aria-selected')).toBe('false');
	expect(options[1].getAttribute('aria-selected')).toBe('true');
	expect(document.activeElement).toBe(input);

	input.value = 'no command can match this';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	expect(input.hasAttribute('aria-activedescendant')).toBe(false);

	dialog.dispatchEvent(new Event('close'));
	expect(input.getAttribute('aria-expanded')).toBe('false');
});

it('uses Bookmarks and 书签 for user-visible link commands', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value() {
			this.setAttribute('open', '');
		},
	});
	document.body.innerHTML = '<main class="app-shell" data-page="links"></main>';
	const { openCommandPalette } = await import('./commands');

	openCommandPalette();
	let dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	let input = dialog.querySelector<HTMLInputElement>('[role="combobox"]')!;
	input.value = 'bookmarks';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	let text = dialog.querySelector('.command-results')?.textContent ?? '';
	expect(text).toContain('Go to bookmarks');
	expect(text).toContain('Search current bookmarks');
	expect(text).toContain('Refresh bookmarks');
	expect(text).not.toContain('Links');
	dialog.dispatchEvent(new Event('close'));

	setLocale('zh');
	openCommandPalette();
	dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	input = dialog.querySelector<HTMLInputElement>('[role="combobox"]')!;
	input.value = '书签';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	text = dialog.querySelector('.command-results')?.textContent ?? '';
	expect(text).toContain('前往书签');
	expect(text).toContain('搜索当前书签');
	expect(text).toContain('刷新书签');
	expect(text).not.toContain('链接');
});
