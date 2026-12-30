import { noteIdFromPath } from './routes';
import { pageFromPath } from '../shell';
import { MOBILE_VIEWPORT_QUERY } from '../ui/viewport';
import { currentSelectedNoteId, paintNotes } from './controller';
import {
	flushMobileNote,
	mobileNoteDialogOpen,
	mobileNoteId,
	notesData,
	setFlushMobileNote,
	setMobileNoteDialogOpen,
	setMobileNoteId,
} from './store';

function closeMobileEditor(): string | undefined {
	const selectedId = mobileNoteId;
	const flush = flushMobileNote;
	setMobileNoteDialogOpen(false);
	setFlushMobileNote(null);
	setMobileNoteId(undefined);
	document.querySelector<HTMLDialogElement>('#note-dialog[open]')?.close();
	// Navigation must remain responsive while an offline save is pending.
	void flush?.();
	return selectedId;
}

export function installNoteNavigation(render: () => Promise<void>): () => void {
	const viewport = matchMedia(MOBILE_VIEWPORT_QUERY);
	let closingSheet = false;
	const onViewportChange = () => {
		if (pageFromPath() !== 'notes' || !notesData || closingSheet) return;
		if (viewport.matches) {
			const selectedId = currentSelectedNoteId();
			if (!mobileNoteDialogOpen && selectedId) paintNotes(notesData, selectedId, true);
		} else if (history.state?.bottomSheetId && document.querySelector('.bottom-sheet')) {
			closingSheet = true;
			history.back();
		} else if (mobileNoteDialogOpen) {
			// The editor now owns a real note URL. Keep its position in the wiki history.
			paintNotes(notesData, closeMobileEditor(), false);
		} else {
			paintNotes(notesData, currentSelectedNoteId());
		}
	};
	const onPopState = () => {
		const bottomSheet = document.querySelector<HTMLElement>('.bottom-sheet');
		if (bottomSheet || closingSheet) {
			closingSheet = false;
			bottomSheet?.dispatchEvent(new CustomEvent('r2:close-bottom-sheet'));
			if (!viewport.matches) onViewportChange();
			return;
		}
		if (mobileNoteDialogOpen) {
			const selectedId = closeMobileEditor();
			if (pageFromPath() === 'notes' && notesData && !noteIdFromPath()) {
				paintNotes(notesData, selectedId, false);
				return;
			}
		}
		void render();
	};
	viewport.addEventListener('change', onViewportChange);
	window.addEventListener('popstate', onPopState);
	return () => {
		viewport.removeEventListener('change', onViewportChange);
		window.removeEventListener('popstate', onPopState);
	};
}
