/** @vitest-environment jsdom */

import { expect, it, vi } from 'vitest';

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
