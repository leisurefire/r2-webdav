/** @vitest-environment jsdom */

import { expect, it, vi } from 'vitest';

it('bounds and lazily parses note view preferences', async () => {
	const values = new Map<string, string>();
	const getItem = vi.fn((key: string) => values.get(key) ?? null);
	vi.stubGlobal('localStorage', {
		getItem,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	const {
		MAX_NOTE_VIEW_PREFERENCES_CHARACTERS,
		NOTE_VIEW_PREFERENCES_KEY,
		noteViewPreferences,
		resetNoteViewPreferencesCache,
	} = await import('./editorPane');
	const noteId = '00000000-0000-4000-8000-000000000001';
	values.set(NOTE_VIEW_PREFERENCES_KEY, 'x'.repeat(MAX_NOTE_VIEW_PREFERENCES_CHARACTERS + 1));
	resetNoteViewPreferencesCache();
	expect(noteViewPreferences(noteId)).toEqual({
		fullWidth: false,
		font: 'sans',
		editingMode: 'live',
		lineNumbers: false,
	});
	expect(values.has(NOTE_VIEW_PREFERENCES_KEY)).toBe(false);

	values.set(NOTE_VIEW_PREFERENCES_KEY, JSON.stringify({ [noteId]: { fullWidth: true, font: 'serif' } }));
	resetNoteViewPreferencesCache();
	getItem.mockClear();
	expect(noteViewPreferences(noteId)).toEqual({
		fullWidth: true,
		font: 'serif',
		editingMode: 'live',
		lineNumbers: false,
	});
	expect(noteViewPreferences(noteId)).toEqual({
		fullWidth: true,
		font: 'serif',
		editingMode: 'live',
		lineNumbers: false,
	});
	expect(getItem).toHaveBeenCalledTimes(1);
});

it('renders failed editor content as inert text and disables content search', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		get length() {
			return values.size;
		},
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
		clear: () => values.clear(),
		key: (index: number) => [...values.keys()][index] ?? null,
	});
	document.body.innerHTML = '<div id="app"></div>';
	const { renderNoteEditorLoadFailure } = await import('./editorPane');
	const source = document.createElement('div');
	source.className = 'note-source-pending';
	source.setAttribute('aria-busy', 'true');
	const find = document.createElement('button');
	const content = '<img src=x onerror="globalThis.compromised=true">\n# Safe text';

	renderNoteEditorLoadFailure(source, content, [find], 'en');

	expect(source.classList.contains('note-source-pending')).toBe(false);
	expect(source.hasAttribute('aria-busy')).toBe(false);
	expect(source.querySelector('img')).toBeNull();
	expect(source.querySelector('pre')?.textContent).toBe(content);
	expect(source.querySelector('[role="alert"]')?.textContent).toContain('read-only copy');
	expect(find.disabled).toBe(true);
	expect(find.getAttribute('aria-label')).toBe('Content editor unavailable');
});
