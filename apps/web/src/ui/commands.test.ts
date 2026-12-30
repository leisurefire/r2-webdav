/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';

afterEach(() => {
	document.body.replaceChildren();
	setLocale('en');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('leaves Ctrl+K and Cmd+K to the host and retains module shortcuts', async () => {
	document.body.innerHTML = '<main class="app-shell" data-page="notes"></main>';
	const { installCommandSystem } = await import('./commands');
	installCommandSystem();
	for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
		const event = new KeyboardEvent('keydown', { key: 'k', cancelable: true, ...modifiers });
		document.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false);
	}
	expect(document.querySelector('dialog')).toBeNull();
	const search = vi.fn();
	document.addEventListener('truespace:command:notes-search', search, { once: true });
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true }));
	expect(search).toHaveBeenCalledOnce();
	window.dispatchEvent(new Event('pagehide'));
});

it('skips document queries for typing, including shortcut letters and IME composition', async () => {
	document.body.innerHTML =
		'<main class="app-shell" data-page="files"><input type="search"><div class="cm-editor"><span></span></div></main>';
	const { installCommandSystem } = await import('./commands');
	installCommandSystem();
	const input = document.querySelector('input')!;
	const editor = document.querySelector('span')!;
	const query = vi.spyOn(document, 'querySelector');
	for (const target of [input, editor]) {
		for (const key of 'truespacegsearch?/') {
			const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
			target.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(false);
		}
		target.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, isComposing: true, bubbles: true }));
	}
	expect(query).not.toHaveBeenCalled();
});

it('routes overlapping shortcuts by page and respects modal visibility and chord expiry', async () => {
	document.body.innerHTML = '<main class="app-shell" data-page="files"></main><dialog></dialog>';
	const { installCommandSystem } = await import('./commands');
	installCommandSystem();
	const dispatch = (key: string) => !document.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
	const modal = document.querySelector('dialog')!;
	const shell = document.querySelector<HTMLElement>('.app-shell')!;
	const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
	expect(dispatch('g')).toBe(true);
	expect(dispatch('r')).toBe(false);
	expect(dispatch('g')).toBe(true);
	clock.mockReturnValue(1300);
	expect(dispatch('r')).toBe(true);
	shell.dataset.page = 'notes';
	expect(dispatch('r')).toBe(false);
	shell.dataset.page = 'links';
	expect(dispatch('r')).toBe(true);
	modal.open = true;
	expect(dispatch('r')).toBe(false);
	expect(dispatch('g')).toBe(false);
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
		button.dataset.commandId = 'notes.create';
		button.innerHTML = '<kbd aria-hidden="true"></kbd>';
		document.querySelector('main')!.append(button);
		await Promise.resolve();
		expect(frames).toHaveLength(1);
		frames[0](0);
		expect(button.getAttribute('aria-keyshortcuts')).toBeTruthy();
		expect(button.querySelector('kbd')?.textContent).toMatch(/^(Ctrl|Cmd)\+N$/);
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

it('keeps the shortcut reference searchable without executable command results', async () => {
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value() {
			this.setAttribute('open', '');
		},
	});
	document.body.innerHTML = '<main class="app-shell" data-page="files"></main>';
	const { openShortcutHelp } = await import('./commands');
	openShortcutHelp();
	const dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	const input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
	expect(input.placeholder).toBe('Search shortcuts…');
	expect(document.activeElement).toBe(input);
	expect(dialog.querySelector('.command-result small')?.textContent).toBe('Files');
	expect(dialog.querySelector('button, [data-command-result]')).toBeNull();
	expect(dialog.textContent).not.toContain('Open command center');
	input.value = 'ArrowUp';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	expect(dialog.textContent).toContain('Go to parent folder');
	input.value = 'nonexistent shortcut';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	expect(dialog.querySelector('[role="status"]')?.textContent).toBe('No matching shortcuts');
	dialog.dispatchEvent(new Event('close'));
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
	const { openShortcutHelp } = await import('./commands');

	openShortcutHelp();
	let dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	let input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
	input.value = 'bookmarks';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	let text = dialog.querySelector('.command-results')?.textContent ?? '';
	expect(text).toContain('Go to bookmarks');
	expect(text).toContain('Search current bookmarks');
	expect(text).toContain('Refresh bookmarks');
	expect(text).not.toContain('Links');
	dialog.dispatchEvent(new Event('close'));

	setLocale('zh');
	openShortcutHelp();
	dialog = document.querySelector<HTMLDialogElement>('.command-dialog')!;
	input = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
	input.value = '书签';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	text = dialog.querySelector('.command-results')?.textContent ?? '';
	expect(text).toContain('前往书签');
	expect(text).toContain('搜索当前书签');
	expect(text).toContain('刷新书签');
	expect(text).not.toContain('链接');
});
