/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import { ensureMobileNoteRoute, visitNote } from './routes';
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
	vi.clearAllMocks();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	history.replaceState({}, '', '/notes');
	document.body.replaceChildren();
});

function setup(mobile = false) {
	history.replaceState({}, '', '/notes');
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

it('keeps the full note link on desktop without waiting for a network save', () => {
	const { resize } = setup(true);
	const back = vi.spyOn(history, 'back').mockImplementation(() => {});
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-1');
	history.replaceState({ noteDialog: 'note-1' }, '', '/notes/note-1?mode=read#part');
	setFlushMobileNote(() => new Promise(() => {}));
	document.body.innerHTML = '<dialog id="note-dialog" open></dialog>';
	const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
	dialog.close = vi.fn(() => dialog.removeAttribute('open'));
	resize(false);
	expect(back).not.toHaveBeenCalled();
	expect(location.pathname + location.search + location.hash).toBe('/notes/note-1?mode=read#part');
	expect(dialog.close).toHaveBeenCalledOnce();
	expect(mobileNoteDialogOpen).toBe(false);
	expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', false);
});

it.each([true, false])('closes only the action sheet on resize and honors the final width (mobile %s)', (narrow) => {
	const { resize } = setup(true);
	const back = vi.spyOn(history, 'back').mockImplementation(() => {});
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-1');
	history.replaceState({ noteDialog: 'note-1', bottomSheetId: 'sheet' }, '', '/notes/note-1');
	const sheet = document.createElement('div');
	sheet.className = 'bottom-sheet';
	sheet.addEventListener('r2:close-bottom-sheet', () => sheet.remove());
	document.body.append(sheet);
	resize(false);
	resize(narrow);
	expect(back).toHaveBeenCalledOnce();
	history.replaceState({ noteDialog: 'note-1' }, '', '/notes/note-1');
	window.dispatchEvent(new PopStateEvent('popstate'));
	expect(sheet.isConnected).toBe(false);
	expect(mobileNoteDialogOpen).toBe(narrow);
	if (narrow) expect(paintNotes).not.toHaveBeenCalled();
	else expect(paintNotes).toHaveBeenCalledWith(notesData, 'note-1', false);
	expect(back).toHaveBeenCalledOnce();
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

it('adds a single editor entry on mobile and reuses it on refresh', () => {
	setup(true);
	const length = history.length;
	visitNote('note-1');
	ensureMobileNoteRoute('note-1');
	ensureMobileNoteRoute('note-1');
	expect(history.length).toBe(length + 1);
	expect(history.state?.noteDialog).toBe('note-1');
	expect(location.pathname).toBe('/notes/note-1');
});

it('opens a direct link above the list and keeps the entire link on reload', () => {
	setup(true);
	const link = '/notes/note-1?mode=read#part';
	history.replaceState({}, '', link);
	const replace = vi.spyOn(history, 'replaceState');
	const push = vi.spyOn(history, 'pushState');
	ensureMobileNoteRoute('note-1');
	ensureMobileNoteRoute('note-1');
	expect(replace).toHaveBeenCalledExactlyOnceWith({}, '', '/notes');
	expect(push).toHaveBeenCalledTimes(1);
	expect(location.pathname + location.search + location.hash).toBe(link);
});

it('resolves an earlier wiki link when Back returns to another mobile note', () => {
	const { render } = setup(true);
	setMobileNoteDialogOpen(true);
	setMobileNoteId('note-2');
	history.replaceState({ noteDialog: 'note-1' }, '', '/notes/note-1');
	window.dispatchEvent(new PopStateEvent('popstate'));
	expect(mobileNoteDialogOpen).toBe(false);
	expect(render).toHaveBeenCalledOnce();
});
