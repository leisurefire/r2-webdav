/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import { installNoteNavigation } from './navigation';
import { currentSelectedNoteId, paintNotes } from './controller';
import { pageFromPath } from '../shell';
import {
	mobileNoteDialogOpen,
	notesData,
	resetNotesStore,
	setFlushMobileNote,
	setMobileNoteDialogOpen,
	setMobileNoteId,
	setNotesData,
} from './store';

vi.mock('./controller', () => ({
	currentSelectedNoteId: vi.fn((): string | undefined => 'note-1'),
	paintNotes: vi.fn(),
}));
vi.mock('../shell', () => ({ pageFromPath: vi.fn(() => 'notes') }));

let dispose = () => {};
afterEach(() => {
	dispose();
	resetNotesStore();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

function setup(mobile = false) {
	const target = new EventTarget();
	const viewport = Object.assign(target, { matches: mobile });
	vi.stubGlobal('matchMedia', () => viewport);
	const render = vi.fn(async () => {});
	setNotesData({ items: [], page: 1, pageSize: 50, total: 0, hasMore: false });
	dispose = installNoteNavigation(render);
	return {
		render,
		resize: (matches: boolean) => {
			viewport.matches = matches;
			target.dispatchEvent(new Event('change'));
		},
	};
}

it('opens the selected desktop note as a mobile dialog when the window narrows', () => {
	const { resize } = setup();
	resize(true);
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', true);
});

it('mounts a desktop editor when widening from the mobile list', () => {
	const { resize } = setup(true);
	resize(false);
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1');
});

it('consumes one modal history entry and closes the dialog without waiting for a network save', () => {
	const { resize } = setup(true);
	const back = vi.spyOn(history, 'back').mockImplementation(() => {});
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-1');
	setFlushMobileNote(() => new Promise(() => {}));
	document.body.innerHTML = '<dialog id="note-dialog" open></dialog>';
	const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
	dialog.close = vi.fn(() => dialog.removeAttribute('open'));
	resize(false);
	resize(false);
	expect(back).toHaveBeenCalledOnce();
	window.dispatchEvent(new PopStateEvent('popstate'));
	expect(dialog.close).toHaveBeenCalledOnce();
	expect(mobileNoteDialogOpen).toBe(false);
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', false);
});

it('reopens the same mobile note if the viewport narrows again before history.back finishes', () => {
	const { resize } = setup(true);
	vi.spyOn(history, 'back').mockImplementation(() => {});
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-1');
	resize(false);
	resize(true);
	window.dispatchEvent(new PopStateEvent('popstate'));
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', true);
});

it('leaves mobile Back on the list and ignores resize outside notes or without a selection', () => {
	const { resize } = setup(true);
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-1');
	window.dispatchEvent(new PopStateEvent('popstate'));
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', false);
	vi.mocked(paintNotes).mockClear();
	vi.mocked(pageFromPath).mockReturnValue('files');
	resize(true);
	expect(paintNotes).not.toHaveBeenCalled();
	vi.mocked(pageFromPath).mockReturnValue('notes');
	vi.mocked(currentSelectedNoteId).mockReturnValue(undefined);
	resize(true);
	expect(paintNotes).not.toHaveBeenCalled();
});
