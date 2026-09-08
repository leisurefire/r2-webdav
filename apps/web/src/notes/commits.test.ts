/** @vitest-environment jsdom */

import type { Note, NotePage } from '@r2-webdav/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../api/client';
import {
	captureNoteSyncSnapshot,
	discardNoteCommit,
	flushAllNoteCommits,
	flushNoteCommit,
	NOTE_AUTOSAVE_IDLE_DELAY,
	NOTE_AUTOSAVE_INTERVAL,
	noteCommitState,
	noteCommitStates,
	noteMutationFieldEpochs,
	pauseNoteCommitForDelete,
	protectedNoteFieldsSince,
	prepareNotesForSessionEnd,
	queueNoteCommit,
	releaseNoteSyncSnapshot,
	resumePausedNoteCommit,
	resumeNotesForSession,
	restoreNoteOutbox,
	savePendingNote,
} from './commits';
import { NOTE_OUTBOX_KEY, noteOutbox } from './outbox';
import { installNoteSaveLifecycle } from './lifecycle';
import { notesData, setNotesData } from './store';

function fixture(): { note: Note; page: NotePage } {
	const note: Note = {
		id: '2db41b4b-17d3-4aba-ae70-b34ef69ae306',
		title: 'Draft',
		content: 'before',
		pinned: false,
		archived: false,
		folderId: null,
		createdAt: '2026-08-20T00:00:00.000Z',
		updatedAt: '2026-08-20T00:00:00.000Z',
		accessedAt: '2026-08-20T00:00:00.000Z',
	};
	return { note, page: { items: [note], page: 1, pageSize: 50, total: 1, hasMore: false } };
}

beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
});

afterEach(() => {
	resumeNotesForSession();
	vi.restoreAllMocks();
	for (const noteId of [...noteCommitStates.keys()]) discardNoteCommit(noteId);
	noteMutationFieldEpochs.clear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe('autosave triggers', () => {
	it('debounces typing and sends the latest content after the idle delay', async () => {
		vi.useFakeTimers();
		const { note, page } = fixture();
		const update = vi.spyOn(api, 'updateNote').mockResolvedValue({ ...note, content: 'latest' });
		queueNoteCommit(page, note, { content: 'first' });
		await vi.advanceTimersByTimeAsync(1_000);
		queueNoteCommit(page, note, { content: 'latest' });
		await vi.advanceTimersByTimeAsync(NOTE_AUTOSAVE_IDLE_DELAY - 1);
		expect(update).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(update).toHaveBeenCalledExactlyOnceWith(note.id, { content: 'latest' }, note.updatedAt);
	});

	it('persists recovery data during continuous typing and saves at the maximum interval', async () => {
		vi.useFakeTimers();
		const { note, page } = fixture();
		const update = vi.spyOn(api, 'updateNote').mockResolvedValue(note);
		for (let elapsed = 0; elapsed < NOTE_AUTOSAVE_INTERVAL; elapsed += 500) {
			queueNoteCommit(page, note, { content: `draft ${elapsed}` });
			await vi.advanceTimersByTimeAsync(500);
			if (elapsed === 4_500) {
				expect(JSON.parse(localStorage.getItem(NOTE_OUTBOX_KEY)!)[0].changes.content).toBe('draft 4500');
				expect(update).not.toHaveBeenCalled();
			}
		}
		expect(update).toHaveBeenCalledExactlyOnceWith(note.id, { content: 'draft 7500' }, note.updatedAt);
	});

	it('does not requeue the in-flight patch when a refresh restores the outbox', async () => {
		const { note, page } = fixture();
		let resolve!: (note: Note) => void;
		const update = vi.spyOn(api, 'updateNote').mockReturnValue(
			new Promise((done) => {
				resolve = done;
			}),
		);
		queueNoteCommit(page, note, { content: 'saved once' });
		const state = noteCommitStates.get(note.id)!;
		const saving = savePendingNote(state);
		restoreNoteOutbox(page);
		expect(state.pending).toBeNull();
		expect(state.status).toBe('syncing');
		resolve({ ...note, content: 'saved once' });
		await saving;
		await flushAllNoteCommits();
		expect(update).toHaveBeenCalledOnce();
	});

	it('serializes edits made during a save using the acknowledged server version', async () => {
		const { note, page } = fixture();
		const updated = { ...note, content: 'first', updatedAt: '2026-08-21T00:00:00.000Z' };
		let resolve!: (note: Note) => void;
		const update = vi
			.spyOn(api, 'updateNote')
			.mockReturnValueOnce(
				new Promise((done) => {
					resolve = done;
				}),
			)
			.mockResolvedValueOnce({ ...updated, content: 'second' });
		queueNoteCommit(page, note, { content: 'first' });
		void savePendingNote(noteCommitStates.get(note.id)!);
		queueNoteCommit(page, note, { content: 'second' });
		restoreNoteOutbox(page);
		const flushing = flushNoteCommit(note.id);
		expect(update).toHaveBeenCalledOnce();
		resolve(updated);
		await flushing;
		expect(update).toHaveBeenNthCalledWith(2, note.id, { content: 'second' }, updated.updatedAt);
		expect(note.content).toBe('second');
		expect(noteOutbox.has(note.id)).toBe(false);
	});

	it('keeps deletion paused during background flushes and restarts its maximum interval on failure', async () => {
		vi.useFakeTimers();
		const { note, page } = fixture();
		const update = vi.spyOn(api, 'updateNote').mockResolvedValue(note);
		queueNoteCommit(page, note, { content: 'draft' });
		const paused = await pauseNoteCommitForDelete(note);
		await flushAllNoteCommits();
		expect(update).not.toHaveBeenCalled();
		resumePausedNoteCommit(paused);
		expect(paused.state?.intervalTimer).not.toBe(0);
		await vi.advanceTimersByTimeAsync(NOTE_AUTOSAVE_IDLE_DELAY);
		expect(update).toHaveBeenCalledOnce();
	});

	it('respects retry backoff when a flush is already waiting on a failed save', async () => {
		vi.useFakeTimers();
		const { note, page } = fixture();
		let reject!: (error: Error) => void;
		const update = vi
			.spyOn(api, 'updateNote')
			.mockReturnValueOnce(
				new Promise((_, fail) => {
					reject = fail;
				}),
			)
			.mockResolvedValue(note);
		queueNoteCommit(page, note, { content: 'retry' });
		void savePendingNote(noteCommitStates.get(note.id)!);
		const flushing = flushNoteCommit(note.id);
		reject(new Error('offline'));
		await flushing;
		expect(update).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1_999);
		expect(update).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(update).toHaveBeenCalledTimes(2);
	});

	it('writes blocked drafts synchronously on pagehide and retries transient failures on reconnect', async () => {
		vi.useFakeTimers();
		const dispose = installNoteSaveLifecycle();
		try {
			const { note, page } = fixture();
			const update = vi.spyOn(api, 'updateNote').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(note);
			queueNoteCommit(page, note, { content: 'recover me' });
			const state = noteCommitStates.get(note.id)!;
			state.blocked = true;
			window.dispatchEvent(new Event('pagehide'));
			expect(JSON.parse(localStorage.getItem(NOTE_OUTBOX_KEY)!)[0].changes.content).toBe('recover me');
			expect(update).not.toHaveBeenCalled();
			state.blocked = false;
			await savePendingNote(state);
			window.dispatchEvent(new Event('online'));
			await vi.advanceTimersByTimeAsync(0);
			expect(update).toHaveBeenCalledTimes(2);
			expect(noteOutbox.has(note.id)).toBe(false);
		} finally {
			dispose();
		}
	});
});

describe('note commit state lifetime', () => {
	it('invalidates old drafts and rows when login starts without an earlier logout', () => {
		const { note, page } = fixture();
		setNotesData(page);
		queueNoteCommit(page, note, { content: 'previous session' });
		resumeNotesForSession();
		expect(notesData).toBeNull();
		expect(noteCommitStates.size).toBe(0);
		expect(noteOutbox.size).toBe(0);
		const next = fixture();
		queueNoteCommit(next.page, next.note, { content: 'current session' });
		expect(noteCommitStates.get(note.id)?.pending?.content).toBe('current session');
	});

	it('resumes saves after login and ignores a previous session save for the same note', async () => {
		const { note, page } = fixture();
		let resolveOld!: (value: Note) => void;
		const oldResponse = new Promise<Note>((resolve) => {
			resolveOld = resolve;
		});
		const update = vi.spyOn(api, 'updateNote').mockReturnValueOnce(oldResponse);
		queueNoteCommit(page, note, { content: 'old session draft' });
		const savingOld = savePendingNote(noteCommitStates.get(note.id)!);
		prepareNotesForSessionEnd();
		resumeNotesForSession();
		const next = fixture();
		queueNoteCommit(next.page, next.note, { content: 'new session draft' });
		const current = noteCommitStates.get(note.id)!;
		resolveOld({ ...note, content: 'old session draft' });
		await expect(savingOld).resolves.toBe(false);
		expect(noteCommitStates.get(note.id)).toBe(current);
		expect(noteOutbox.get(note.id)?.changes.content).toBe('new session draft');
		update.mockResolvedValueOnce({ ...next.note, content: 'new session draft' });
		await expect(savePendingNote(current)).resolves.toBe(true);
		expect(next.note.content).toBe('new session draft');
	});

	it('releases the strong NotePage reference after a successful save', async () => {
		const { note, page } = fixture();
		vi.spyOn(api, 'updateNote').mockResolvedValue({ ...note, content: 'after' });
		queueNoteCommit(page, note, { content: 'after' });
		const state = noteCommitStates.get(note.id)!;
		await savePendingNote(state);
		expect(noteCommitStates.has(note.id)).toBe(false);
		expect(noteMutationFieldEpochs.has(note.id)).toBe(false);
	});

	it('retains mutation epochs until an older in-flight snapshot is released', async () => {
		const { note, page } = fixture();
		const snapshot = captureNoteSyncSnapshot();
		vi.spyOn(api, 'updateNote').mockResolvedValue({ ...note, content: 'after' });
		queueNoteCommit(page, note, { content: 'after' });
		await savePendingNote(noteCommitStates.get(note.id)!);
		expect(noteCommitStates.has(note.id)).toBe(false);
		expect(protectedNoteFieldsSince(snapshot).get(note.id)).toEqual(new Set(['content']));
		releaseNoteSyncSnapshot(snapshot);
		expect(noteMutationFieldEpochs.has(note.id)).toBe(false);
	});

	it('sends the edited server version and keeps a conflicting draft blocked', async () => {
		const { note, page } = fixture();
		const serverVersion = note.updatedAt;
		const update = vi
			.spyOn(api, 'updateNote')
			.mockRejectedValue(new ApiError('Note changed elsewhere', 409, 'CONFLICT'));
		queueNoteCommit(page, note, { content: 'local draft' }, serverVersion);
		const state = noteCommitStates.get(note.id)!;
		await expect(savePendingNote(state)).resolves.toBe(false);
		expect(update).toHaveBeenCalledWith(note.id, { content: 'local draft' }, serverVersion);
		expect(state).toMatchObject({ blocked: true, conflicted: true, status: 'failed' });
		expect(state.pending).toEqual({ content: 'local draft' });
		expect(noteOutbox.get(note.id)).toMatchObject({
			changes: { content: 'local draft' },
			expectedUpdatedAt: serverVersion,
			nextAttemptAt: Number.POSITIVE_INFINITY,
		});

		queueNoteCommit(page, note, { title: 'Still local' }, serverVersion);
		await expect(savePendingNote(state)).resolves.toBe(false);
		expect(update).toHaveBeenCalledTimes(1);
		expect(state.pending).toEqual({ content: 'local draft', title: 'Still local' });
	});

	it.each([404, 412])('keeps a %i stale-version draft blocked after more typing', async (status) => {
		const { note, page } = fixture();
		const update = vi
			.spyOn(api, 'updateNote')
			.mockRejectedValue(new ApiError('Version cannot be applied', status, 'CONFLICT'));
		queueNoteCommit(page, note, { content: 'local draft' }, note.updatedAt);
		const state = noteCommitStates.get(note.id)!;
		await expect(savePendingNote(state)).resolves.toBe(false);
		queueNoteCommit(page, note, { title: 'Still local' }, note.updatedAt);
		await expect(savePendingNote(state)).resolves.toBe(false);
		expect(update).toHaveBeenCalledTimes(1);
		expect(state).toMatchObject({ blocked: true, conflicted: true });
		expect(noteOutbox.get(note.id)?.changes).toEqual({ content: 'local draft', title: 'Still local' });
	});

	it('pauses deletion without discarding a pending recovery draft', async () => {
		const { note, page } = fixture();
		const serverVersion = note.updatedAt;
		queueNoteCommit(page, note, { content: 'unsaved draft' }, serverVersion);
		const handle = await pauseNoteCommitForDelete(note);
		expect(handle.expectedUpdatedAt).toBe(serverVersion);
		expect(handle.state).toMatchObject({ paused: true, pending: { content: 'unsaved draft' } });
		expect(noteOutbox.get(note.id)?.changes).toEqual({ content: 'unsaved draft' });
		resumePausedNoteCommit(handle);
		expect(noteCommitStates.get(note.id)).toMatchObject({ paused: false, pending: { content: 'unsaved draft' } });
	});

	it('releases a settled paused state when deletion fails', async () => {
		const { note, page } = fixture();
		const state = noteCommitState(page, note);
		state.paused = true;
		state.status = 'synced';
		state.pending = null;
		resumePausedNoteCommit({ expectedUpdatedAt: note.updatedAt, state });
		expect(noteCommitStates.has(note.id)).toBe(false);
	});
});
