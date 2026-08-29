/** @vitest-environment jsdom */

import type { Note, NotePage } from '@r2-webdav/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../api/client';
import {
	captureNoteSyncSnapshot,
	discardNoteCommit,
	noteCommitState,
	noteCommitStates,
	noteMutationFieldEpochs,
	pauseNoteCommitForDelete,
	protectedNoteFieldsSince,
	queueNoteCommit,
	releaseNoteSyncSnapshot,
	resumePausedNoteCommit,
	savePendingNote,
} from './commits';
import { noteOutbox } from './outbox';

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

afterEach(() => {
	vi.restoreAllMocks();
	for (const noteId of [...noteCommitStates.keys()]) discardNoteCommit(noteId);
	noteMutationFieldEpochs.clear();
});

describe('note commit state lifetime', () => {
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
