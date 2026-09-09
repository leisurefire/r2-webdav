/** @vitest-environment jsdom */

import type { Note, NotePage } from '@r2-webdav/shared-types';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import {
	discardNoteCommit,
	hasUnsyncedNoteChanges,
	noteCommitStates,
	queueNoteCommit,
	savePendingNote,
} from './commits';
import { installNoteSaveLifecycle } from './lifecycle';
import { groupNotesByFolder } from './folderTree';
import {
	emptyNotePage,
	ensureFolderNotesLoaded,
	ensureNoteContent,
	fetchNoteForNavigation,
	loadArchivedNotes,
	optimisticallyUpdateNote,
	resetNoteScopes,
} from './scope';
import {
	archivedNotesData,
	noteContentLoaded,
	notesData,
	resetNotesStore,
	setArchivedNotesData,
	setNotesData,
} from './store';

vi.mock('./page', () => ({ currentSelectedNoteId: () => undefined, replaceNotesSidebar: vi.fn() }));
vi.mock('../shell', () => ({ pageFromPath: () => 'notes', toast: vi.fn(), errorMessage: String }));
vi.mock('./editorPane', () => ({ syncNoteMetadata: vi.fn(), syncNotePinControls: vi.fn() }));

function note(archived = false): Note {
	return {
		id: '2db41b4b-17d3-4aba-ae70-b34ef69ae306',
		title: 'Note',
		content: 'hydrated body',
		pinned: false,
		archived,
		folderId: null,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		accessedAt: '2026-01-01T00:00:00.000Z',
	};
}

function page(items: Note[]): NotePage {
	return { ...emptyNotePage(), items, total: items.length };
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

afterEach(() => {
	for (const id of noteCommitStates.keys()) discardNoteCommit(id);
	vi.restoreAllMocks();
	setNotesData(null);
	setArchivedNotesData(null);
	noteContentLoaded.clear();
	resetNoteScopes();
	localStorage?.clear();
});

it('keeps cached orphan notes visible without treating a read-only refresh as an edit', async () => {
	const orphan = { ...note(), folderId: '00000000-0000-4000-8000-000000000099' };
	const original = { ...orphan };
	setNotesData(page([orphan]));
	noteContentLoaded.add(orphan.id);
	vi.spyOn(api, 'notes').mockResolvedValue(page([]));
	const update = vi.spyOn(api, 'updateNote').mockResolvedValue(orphan);
	const dispose = installNoteSaveLifecycle();
	try {
		await ensureFolderNotesLoaded(null, true);
		const unload = new Event('beforeunload', { cancelable: true });
		window.dispatchEvent(unload);
		expect(unload.defaultPrevented).toBe(false);
		expect(hasUnsyncedNoteChanges()).toBe(false);
		expect(update).not.toHaveBeenCalled();
		expect(orphan).toEqual(original);
		expect(groupNotesByFolder(notesData!.items, []).get(null)).toEqual([orphan]);
	} finally {
		dispose();
	}
});

it('ignores unchanged editor values without touching timestamps or requesting an unload confirmation', () => {
	const loaded = note();
	const original = { ...loaded };
	const data = page([loaded]);
	setNotesData(data);
	const dispose = installNoteSaveLifecycle();
	try {
		optimisticallyUpdateNote(data, loaded, { title: loaded.title, content: loaded.content });
		const unload = new Event('beforeunload', { cancelable: true });
		window.dispatchEvent(unload);
		expect(unload.defaultPrevented).toBe(false);
		expect(loaded).toEqual(original);
		expect(noteCommitStates.size).toBe(0);
	} finally {
		dispose();
	}
});

it('clears the unload warning and restores the saved timestamp when editor changes are undone', () => {
	const loaded = note();
	const original = { ...loaded };
	const data = page([loaded]);
	setNotesData(data);
	const dispose = installNoteSaveLifecycle();
	try {
		optimisticallyUpdateNote(data, loaded, { content: 'temporary edit' });
		expect(hasUnsyncedNoteChanges()).toBe(true);
		optimisticallyUpdateNote(data, loaded, { content: original.content });
		const unload = new Event('beforeunload', { cancelable: true });
		window.dispatchEvent(unload);
		expect(unload.defaultPrevented).toBe(false);
		expect(loaded).toEqual(original);
		expect(noteCommitStates.size).toBe(0);
	} finally {
		dispose();
	}
});

it('preserves the hydrated body and object when the archive metadata is refreshed', async () => {
	const loaded = note(true);
	setArchivedNotesData(page([loaded]));
	noteContentLoaded.add(loaded.id);
	vi.spyOn(api, 'notes').mockResolvedValue(page([{ ...loaded, content: '' }]));
	const get = vi.spyOn(api, 'getNote');
	await loadArchivedNotes(true);
	expect(archivedNotesData!.items[0]).toBe(loaded);
	await ensureNoteContent(archivedNotesData!.items[0]);
	expect(archivedNotesData!.items[0].content).toBe('hydrated body');
	expect(get).not.toHaveBeenCalled();
});

it('invalidates a hydrated body when metadata announces a newer server version', async () => {
	const loaded = note();
	setNotesData(page([loaded]));
	noteContentLoaded.add(loaded.id);
	const updated = { ...loaded, content: 'remote body', updatedAt: '2026-01-02T00:00:00.000Z' };
	vi.spyOn(api, 'notes').mockResolvedValue(page([{ ...updated, content: '' }]));
	const get = vi.spyOn(api, 'getNote').mockResolvedValue(updated);
	await ensureFolderNotesLoaded(null, true);
	expect(noteContentLoaded.has(loaded.id)).toBe(false);
	await ensureNoteContent(notesData!.items[0]);
	expect(get).toHaveBeenCalledOnce();
	expect(notesData!.items[0].content).toBe('remote body');
});

it('hydrates a row replaced while its body fetch is pending', async () => {
	const loaded = note();
	const first = { ...loaded, content: '' };
	setNotesData(page([first]));
	const response = deferred<Note>();
	vi.spyOn(api, 'getNote').mockReturnValue(response.promise);
	const fetching = ensureNoteContent(first);
	const replacement = { ...first };
	setNotesData(page([replacement]));
	response.resolve(loaded);
	await fetching;
	expect(noteContentLoaded.has(loaded.id)).toBe(true);
	expect(replacement.content).toBe('hydrated body');
});

it('fetches a new session body independently and ignores the previous session response', async () => {
	const loaded = note();
	const old = { ...loaded, content: '' };
	setNotesData(page([old]));
	const oldResponse = deferred<Note>();
	const get = vi.spyOn(api, 'getNote').mockReturnValueOnce(oldResponse.promise);
	const pending = ensureNoteContent(old);
	resetNotesStore();
	const current = { ...loaded, content: '' };
	setNotesData(page([current]));
	get.mockResolvedValueOnce({ ...loaded, content: 'new session body' });
	await ensureNoteContent(current);
	oldResponse.resolve({ ...loaded, content: 'old session body' });
	await pending;
	expect(current.content).toBe('new session body');
	expect(noteContentLoaded.has(current.id)).toBe(true);
});

it('protects a local save acknowledged during a navigation body fetch', async () => {
	const loaded = note();
	setNotesData(page([loaded]));
	const response = deferred<Note>();
	vi.spyOn(api, 'getNote').mockReturnValue(response.promise);
	const fetching = fetchNoteForNavigation(loaded.id);
	const previous = { ...loaded };
	loaded.content = 'local edit';
	loaded.updatedAt = '2026-01-02T00:00:00.000Z';
	queueNoteCommit(notesData!, loaded, { content: 'local edit' }, previous.updatedAt);
	vi.spyOn(api, 'updateNote').mockResolvedValue({ ...loaded });
	await savePendingNote(noteCommitStates.get(loaded.id)!);
	response.resolve(previous);
	await fetching;
	expect(notesData!.items[0].content).toBe('local edit');
	expect(notesData!.items[0].updatedAt).toBe('2026-01-02T00:00:00.000Z');
});

it('ignores a navigation response after another note was selected', async () => {
	const response = deferred<Note>();
	vi.spyOn(api, 'getNote').mockReturnValue(response.promise);
	let current = true;
	const fetching = fetchNoteForNavigation(note().id, () => current);
	current = false;
	response.resolve(note());
	await expect(fetching).resolves.toBeNull();
	expect(notesData).toBeNull();
	expect(noteContentLoaded.size).toBe(0);
});

it('does not resurrect a note unarchived and acknowledged during an older archive request', async () => {
	const loaded = note(true);
	const archive = page([loaded]);
	setArchivedNotesData(archive);
	setNotesData(emptyNotePage());
	const response = deferred<NotePage>();
	const listing = vi.spyOn(api, 'notes').mockReturnValue(response.promise);
	const loading = loadArchivedNotes(true);
	await vi.waitFor(() => expect(listing).toHaveBeenCalledOnce());
	const old = { ...loaded, content: '' };
	loaded.archived = false;
	loaded.updatedAt = '2026-01-02T00:00:00.000Z';
	archive.items = [];
	notesData!.items.push(loaded);
	vi.spyOn(api, 'updateNote').mockResolvedValue({ ...loaded });
	queueNoteCommit(notesData!, loaded, { archived: false }, old.updatedAt);
	await savePendingNote(noteCommitStates.get(loaded.id)!);
	response.resolve(page([old]));
	await loading;
	expect(archivedNotesData!.items).toEqual([]);
	expect(notesData!.items[0].archived).toBe(false);
});
