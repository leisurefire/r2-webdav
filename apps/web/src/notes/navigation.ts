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

export function installNoteNavigation(render: () => Promise<void>): () => void {
	const viewport = matchMedia(MOBILE_VIEWPORT_QUERY);
	let viewportExitPending = false;
	const onViewportChange = () => {
		if (pageFromPath() !== 'notes' || !notesData || viewportExitPending) return;
		if (viewport.matches) {
			const selectedId = currentSelectedNoteId();
			if (!mobileNoteDialogOpen && selectedId) paintNotes(notesData, selectedId, true);
		} else if (mobileNoteDialogOpen) {
			// Consume the modal's history entry before mounting the desktop editor.
			viewportExitPending = true;
			history.back();
		} else {
			// A mobile list has no mounted editor, even though it has a selection.
			paintNotes(notesData, currentSelectedNoteId());
		}
	};
	const onPopState = () => {
		const bottomSheet = document.querySelector<HTMLElement>('.bottom-sheet');
		if (bottomSheet) {
			bottomSheet.dispatchEvent(new CustomEvent('r2:close-bottom-sheet'));
			if (!viewport.matches && mobileNoteDialogOpen) history.back();
			return;
		}
		if (mobileNoteDialogOpen) {
			const reopenMobile = viewportExitPending && viewport.matches;
			viewportExitPending = false;
			const selectedId = mobileNoteId;
			const flush = flushMobileNote;
			setMobileNoteDialogOpen(false);
			setFlushMobileNote(null);
			setMobileNoteId(undefined);
			document.querySelector<HTMLDialogElement>('#note-dialog[open]')?.close();
			// Navigation must remain responsive while an offline save is pending.
			void flush?.();
			if (pageFromPath() === 'notes' && notesData) paintNotes(notesData, selectedId, reopenMobile);
			else void render();
			return;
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
