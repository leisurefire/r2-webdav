import type { Note, NotePage } from '@r2-webdav/shared-types';

interface NotesController {
	currentSelectedNoteId: () => string | undefined;
	deleteNote: (note: Note) => Promise<void>;
	loadMoreNotes: (selectedId?: string, scrollTop?: number) => Promise<void>;
	paintNotes: (data: NotePage, selectedId?: string, openMobile?: boolean) => void;
	renderNotes: (selectedId?: string, forceSync?: boolean, openMobile?: boolean) => Promise<void>;
	replaceNotesSidebar: (data: NotePage, selectedId?: string) => void;
	setNotesTreeScrollTop: (value: number) => void;
	syncNoteMetadata: (note: Note) => void;
	syncNotePinControls: (note: Note) => void;
}

let controller: NotesController | null = null;

export function configureNotesController(next: NotesController): void {
	controller = next;
}

function requireController(): NotesController {
	if (!controller) throw new Error('Notes controller has not been configured');
	return controller;
}

export const currentSelectedNoteId = () => requireController().currentSelectedNoteId();
export const deleteNote = (note: Note) => requireController().deleteNote(note);
export const loadMoreNotes = (selectedId?: string, scrollTop?: number) =>
	requireController().loadMoreNotes(selectedId, scrollTop);
export const paintNotes = (data: NotePage, selectedId?: string, openMobile?: boolean) =>
	requireController().paintNotes(data, selectedId, openMobile);
export const renderNotes = (selectedId?: string, forceSync?: boolean, openMobile?: boolean) =>
	requireController().renderNotes(selectedId, forceSync, openMobile);
export const replaceNotesSidebar = (data: NotePage, selectedId?: string) =>
	requireController().replaceNotesSidebar(data, selectedId);
export const setNotesTreeScrollTop = (value: number) => requireController().setNotesTreeScrollTop(value);
export const syncNoteMetadata = (note: Note) => requireController().syncNoteMetadata(note);
export const syncNotePinControls = (note: Note) => requireController().syncNotePinControls(note);
