import { notesText } from '../i18n/notes';

export type NoteSaveState = 'pending' | 'syncing' | 'synced' | 'failed';

export function noteSaveCopy(state: NoteSaveState): string {
	return notesText(state);
}

export function paintNoteSaveStatus(noteId: string, state: NoteSaveState): void {
	document.querySelectorAll<HTMLElement>(`[data-note-toolbar-id="${CSS.escape(noteId)}"]`).forEach((toolbar) => {
		const status = toolbar.querySelector<HTMLElement>('[data-note-save-status]');
		if (!status) return;
		status.dataset.state = state;
		status.textContent = '';
		status.title = noteSaveCopy(state);
		status.setAttribute('aria-label', noteSaveCopy(state));
	});
}
