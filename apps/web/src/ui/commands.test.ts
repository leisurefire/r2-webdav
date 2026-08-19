/** @vitest-environment jsdom */

import { expect, it, vi } from 'vitest';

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
