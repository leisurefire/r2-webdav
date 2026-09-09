import { mapConcurrent, type Note, type NotePage } from '@r2-webdav/shared-types';
import { api, ApiError } from '../api/client';
import { errorMessage, pageFromPath, toast } from '../shell';
import { cancelPendingNotePagePersistence, persistNotePages } from './cache';
import { discardNoteOutbox, noteOutbox, persistNoteOutbox, type NoteChanges } from './outbox';
import { notesData, notesSessionVersion, resetNotesStore } from './store';
import { sortNotes } from './sorting';
import { paintNoteSaveStatus, type NoteSaveState } from './status';
import type { NoteSyncField, ProtectedNoteFields } from './sync';
import { noteMutationRequestFits } from './validation';

export interface NoteCommitState {
	note: Note;
	data: NotePage;
	pending: NoteChanges | null;
	inflight: NoteChanges | null;
	confirmed: NoteChanges | null;
	active: Promise<boolean> | null;
	idleTimer: number;
	intervalTimer: number;
	status: NoteSaveState;
	failureReported: boolean;
	attempts: number;
	blocked: boolean;
	conflicted: boolean;
	expectedUpdatedAt: string;
	paused: boolean;
}

export const NOTE_AUTOSAVE_IDLE_DELAY = 2_500;
export const NOTE_AUTOSAVE_INTERVAL = 8_000;
export const NOTE_AUTOSAVE_RETRY_DELAY = 10_000;
export const noteCommitStates = new Map<string, NoteCommitState>();
let noteSessionEnding = false;

export function noteCommitState(
	data: NotePage,
	note: Note,
	expectedUpdatedAt = note.updatedAt,
	confirmed: NoteChanges | null = null,
): NoteCommitState {
	let state = noteCommitStates.get(note.id);
	if (state) {
		state.note = note;
		state.data = data;
		return state;
	}
	state = {
		note,
		data,
		pending: null,
		inflight: null,
		confirmed,
		active: null,
		idleTimer: 0,
		intervalTimer: 0,
		status: 'synced',
		failureReported: false,
		attempts: 0,
		blocked: false,
		conflicted: false,
		expectedUpdatedAt,
		paused: false,
	};
	noteCommitStates.set(note.id, state);
	return state;
}

function editableNoteValues(note: Note): NoteChanges {
	return {
		title: note.title,
		content: note.content,
		pinned: note.pinned,
		archived: note.archived,
		folderId: note.folderId ?? null,
	};
}

export function restoreNoteOutbox(data: NotePage): void {
	if (noteSessionEnding) return;
	const notesById = new Map(data.items.map((note) => [note.id, note]));
	for (const mutation of noteOutbox.values()) {
		const note = notesById.get(mutation.id);
		if (!note) continue;
		const state = noteCommitState(data, note, mutation.expectedUpdatedAt);
		const alreadyQueued = Boolean(state.pending || state.inflight || state.active);
		Object.assign(note, mutation.changes, state.inflight ?? {}, state.pending ?? {}, { updatedAt: mutation.updatedAt });
		// The outbox includes the in-flight patch for recovery. Re-queueing it
		// during an index refresh would send the same edit a second time.
		if (alreadyQueued) continue;
		state.pending = { ...mutation.changes };
		state.attempts = mutation.attempts;
		state.blocked = !Number.isFinite(mutation.nextAttemptAt);
		state.conflicted = state.blocked;
		state.status = state.blocked ? 'failed' : 'pending';
		if (!state.blocked) scheduleNoteCommit(state, Math.max(0, mutation.nextAttemptAt - Date.now()));
	}
}

let noteMutationEpoch = 0;
function nextNoteMutationEpoch(): number {
	return ++noteMutationEpoch;
}
export const noteMutationFieldEpochs = new Map<string, Map<NoteSyncField, number>>();
const confirmedMutationNotes = new Set<string>();
const activeSyncSnapshotEpochs = new Map<number, number>();
let nextSyncSnapshotId = 0;

export interface NoteSyncSnapshot {
	id: number;
	epoch: number;
	dirtyFields: Map<string, Set<NoteSyncField>>;
}

export function noteChangeFields(changes: NoteChanges | null): NoteSyncField[] {
	return changes ? (Object.keys(changes) as NoteSyncField[]) : [];
}

export function recordNoteMutation(noteId: string, changes: NoteChanges): void {
	confirmedMutationNotes.delete(noteId);
	const fields = noteMutationFieldEpochs.get(noteId) ?? new Map<NoteSyncField, number>();
	for (const field of noteChangeFields(changes)) fields.set(field, nextNoteMutationEpoch());
	noteMutationFieldEpochs.set(noteId, fields);
}

export function captureNoteSyncSnapshot(): NoteSyncSnapshot {
	const dirtyFields = new Map<string, Set<NoteSyncField>>();
	for (const [noteId, state] of noteCommitStates) {
		const fields = new Set([...noteChangeFields(state.inflight), ...noteChangeFields(state.pending)]);
		if (fields.size) dirtyFields.set(noteId, fields);
	}
	const snapshot = { id: ++nextSyncSnapshotId, epoch: noteMutationEpoch, dirtyFields };
	activeSyncSnapshotEpochs.set(snapshot.id, snapshot.epoch);
	return snapshot;
}

function pruneConfirmedMutationEpochs(): void {
	let oldestActiveEpoch = Number.POSITIVE_INFINITY;
	for (const epoch of activeSyncSnapshotEpochs.values()) oldestActiveEpoch = Math.min(oldestActiveEpoch, epoch);
	for (const noteId of confirmedMutationNotes) {
		const fields = noteMutationFieldEpochs.get(noteId);
		if (!fields) {
			confirmedMutationNotes.delete(noteId);
			continue;
		}
		for (const [field, epoch] of fields) {
			// A request captured before this mutation still needs the epoch to
			// protect the acknowledged local value from its older response.
			if (epoch <= oldestActiveEpoch) fields.delete(field);
		}
		if (fields.size) continue;
		noteMutationFieldEpochs.delete(noteId);
		confirmedMutationNotes.delete(noteId);
	}
}

export function releaseNoteSyncSnapshot(snapshot: NoteSyncSnapshot): void {
	activeSyncSnapshotEpochs.delete(snapshot.id);
	pruneConfirmedMutationEpochs();
}

export function protectedNoteFieldsSince(snapshot: NoteSyncSnapshot): ProtectedNoteFields {
	const protectedFields = new Map<string, Set<NoteSyncField>>(
		[...snapshot.dirtyFields].map(([noteId, fields]) => [noteId, new Set(fields)]),
	);
	for (const [noteId, epochs] of noteMutationFieldEpochs) {
		for (const [field, epoch] of epochs) {
			if (epoch <= snapshot.epoch) continue;
			const fields = protectedFields.get(noteId) ?? new Set<NoteSyncField>();
			fields.add(field);
			protectedFields.set(noteId, fields);
		}
	}
	return protectedFields;
}

let pendingNoteNetworkOps = 0;
export function trackNoteNetworkOp<T>(work: Promise<T>): Promise<T> {
	if (noteSessionEnding) return work;
	const session = notesSessionVersion;
	pendingNoteNetworkOps += 1;
	return work.finally(() => {
		if (session === notesSessionVersion) pendingNoteNetworkOps = Math.max(0, pendingNoteNetworkOps - 1);
	});
}

export function hasUnsyncedNoteChanges(): boolean {
	if (noteSessionEnding) return false;
	if (pendingNoteNetworkOps > 0) return true;
	for (const state of noteCommitStates.values()) {
		if (
			state.pending ||
			state.inflight ||
			state.active ||
			state.status === 'pending' ||
			state.status === 'syncing' ||
			state.status === 'failed'
		)
			return true;
	}
	return false;
}

export function scheduleNoteCommit(state: NoteCommitState, delay = NOTE_AUTOSAVE_IDLE_DELAY): void {
	window.clearTimeout(state.idleTimer);
	state.idleTimer = 0;
	if (noteSessionEnding || state.paused || state.blocked || !state.pending) return;
	state.idleTimer = window.setTimeout(() => void savePendingNote(state), delay);
	if (!state.intervalTimer && delay === NOTE_AUTOSAVE_IDLE_DELAY) {
		state.intervalTimer = window.setTimeout(() => {
			state.intervalTimer = 0;
			void savePendingNote(state);
		}, NOTE_AUTOSAVE_INTERVAL);
	}
}

export async function savePendingNote(state: NoteCommitState): Promise<boolean> {
	window.clearTimeout(state.idleTimer);
	window.clearTimeout(state.intervalTimer);
	state.idleTimer = 0;
	state.intervalTimer = 0;
	if (noteSessionEnding || state.paused || noteCommitStates.get(state.note.id) !== state) return false;
	if (state.active) return state.active;
	if (state.blocked) return false;
	if (!state.pending) return true;
	const changes = state.pending;
	state.pending = null;
	state.inflight = changes;
	state.attempts += 1;
	const stored = noteOutbox.get(state.note.id);
	if (stored) {
		stored.changes = { ...changes };
		stored.attempts = state.attempts;
		stored.nextAttemptAt = Date.now();
		persistNoteOutbox(true);
	}
	state.status = 'syncing';
	paintNoteSaveStatus(state.note.id, state.status);
	const isCurrentState = () => !noteSessionEnding && noteCommitStates.get(state.note.id) === state;
	state.active = (async () => {
		try {
			const updated = await api.updateNote(state.note.id, changes, state.expectedUpdatedAt);
			if (!isCurrentState()) return false;
			const localUpdatedAt = state.note.updatedAt;
			state.expectedUpdatedAt = updated.updatedAt;
			state.confirmed = editableNoteValues(updated);
			Object.assign(state.note, updated);
			if (state.pending) {
				Object.assign(state.note, state.pending);
				state.note.updatedAt = localUpdatedAt;
			}
			const current = state.data.items.find((note) => note.id === updated.id);
			if (current && current !== state.note) Object.assign(current, state.note);
			sortNotes(state.data.items);
			persistNotePages(true);
			state.failureReported = false;
			state.attempts = 0;
			if (state.pending) {
				const pending = noteOutbox.get(state.note.id);
				if (pending) {
					pending.changes = { ...state.pending };
					pending.expectedUpdatedAt = state.expectedUpdatedAt;
					pending.updatedAt = state.note.updatedAt;
					pending.attempts = 0;
					pending.nextAttemptAt = Date.now() + NOTE_AUTOSAVE_IDLE_DELAY;
				}
			} else {
				noteOutbox.delete(state.note.id);
			}
			persistNoteOutbox(true);
			state.status = state.pending ? 'pending' : 'synced';
			paintNoteSaveStatus(state.note.id, state.status);
			if (pageFromPath() === 'notes') {
				const { syncNoteMetadata, syncNotePinControls } = await import('./editorPane');
				syncNoteMetadata(state.note);
				if (changes.pinned !== undefined) syncNotePinControls(state.note);
				if (changes.folderId !== undefined || changes.archived !== undefined) {
					const { currentSelectedNoteId, replaceNotesSidebar } = await import('./page');
					replaceNotesSidebar(notesData ?? state.data, currentSelectedNoteId());
				}
			}
			return true;
		} catch (error) {
			if (!isCurrentState()) return false;
			// A failed response may still have committed remotely. Keep subsequent
			// reversions queued until the server has acknowledged their values.
			state.confirmed = null;
			state.pending = { ...changes, ...(state.pending ?? {}) };
			// A 4xx (other than 408/429) is a permanent rejection: keep the edits dirty
			// for a manual retry instead of looping requests that can never succeed.
			state.blocked =
				error instanceof ApiError &&
				error.status >= 400 &&
				error.status < 500 &&
				error.status !== 408 &&
				error.status !== 429;
			state.conflicted = error instanceof ApiError && [404, 409, 412].includes(error.status);
			const pending = noteOutbox.get(state.note.id);
			if (pending) {
				pending.changes = { ...state.pending };
				pending.updatedAt = state.note.updatedAt;
				pending.nextAttemptAt = state.blocked
					? Number.POSITIVE_INFINITY
					: Date.now() + Math.min(60_000, 1_000 * 2 ** Math.min(state.attempts, 6));
				persistNoteOutbox();
			}
			state.status = 'failed';
			paintNoteSaveStatus(state.note.id, state.status);
			if (!state.failureReported) {
				state.failureReported = true;
				toast(errorMessage(error));
			}
			return false;
		} finally {
			state.inflight = null;
			state.active = null;
			if (isCurrentState() && !state.paused && state.pending && !state.blocked) {
				const nextAttemptAt = noteOutbox.get(state.note.id)?.nextAttemptAt ?? Date.now() + NOTE_AUTOSAVE_RETRY_DELAY;
				scheduleNoteCommit(state, Math.max(0, nextAttemptAt - Date.now()));
			} else if (isCurrentState() && !state.pending && state.status === 'synced') {
				// A settled state otherwise retains its Note and entire NotePage for
				// the rest of the session. The painted status is already in the DOM.
				noteCommitStates.delete(state.note.id);
				confirmedMutationNotes.add(state.note.id);
				pruneConfirmedMutationEpochs();
			}
		}
	})();
	return state.active;
}

export function queueNoteCommit(
	data: NotePage,
	note: Note,
	changes: NoteChanges,
	expectedUpdatedAt = note.updatedAt,
	previous?: Note,
): void {
	if (noteSessionEnding || !Object.keys(changes).length) return;
	recordNoteMutation(note.id, changes);
	const state = noteCommitState(data, note, expectedUpdatedAt, previous ? editableNoteValues(previous) : null);
	if (!state.conflicted) state.blocked = false;
	// Compare against the values the current request will save, or the last
	// confirmed document. Recovery drafts have no known baseline until saved.
	const target = { ...(state.confirmed ?? {}), ...(state.inflight ?? {}) };
	const pending: NoteChanges = Object.fromEntries(
		Object.entries({ ...(state.pending ?? {}), ...changes }).filter(
			([field, value]) => !Object.hasOwn(target, field) || value !== target[field as keyof NoteChanges],
		),
	);
	if (!Object.keys(pending).length) {
		state.pending = null;
		window.clearTimeout(state.idleTimer);
		window.clearTimeout(state.intervalTimer);
		state.idleTimer = 0;
		state.intervalTimer = 0;
		if (state.inflight) {
			const stored = noteOutbox.get(note.id);
			if (stored) stored.changes = { ...state.inflight };
			state.status = 'syncing';
		} else {
			note.updatedAt = state.expectedUpdatedAt;
			sortNotes(data.items);
			noteOutbox.delete(note.id);
			noteCommitStates.delete(note.id);
			confirmedMutationNotes.add(note.id);
			pruneConfirmedMutationEpochs();
			state.status = 'synced';
		}
		persistNoteOutbox(true);
		paintNoteSaveStatus(note.id, state.status);
		return;
	}
	const outboxChanges = { ...(state.inflight ?? {}), ...pending };
	if (!noteMutationRequestFits({ ...outboxChanges, expectedUpdatedAt: state.expectedUpdatedAt })) {
		state.blocked = true;
		state.status = 'failed';
		paintNoteSaveStatus(note.id, state.status);
		toast('This note is too large to save. Reduce its content before continuing.');
		return;
	}
	state.pending = pending;
	// Typing during a failed sync must not reset the backoff ladder.
	noteOutbox.set(note.id, {
		id: note.id,
		changes: outboxChanges,
		expectedUpdatedAt: state.expectedUpdatedAt,
		updatedAt: note.updatedAt,
		attempts: state.attempts,
		nextAttemptAt: state.blocked ? Number.POSITIVE_INFINITY : Date.now() + NOTE_AUTOSAVE_IDLE_DELAY,
	});
	persistNoteOutbox();
	state.status = state.blocked ? 'failed' : 'pending';
	paintNoteSaveStatus(note.id, state.status);
	if (!state.blocked) scheduleNoteCommit(state);
}

export interface PausedNoteCommit {
	expectedUpdatedAt: string;
	state: NoteCommitState | null;
}

/** Wait for an in-flight PATCH, then freeze deferred work without dropping its recovery draft. */
export async function pauseNoteCommitForDelete(note: Note): Promise<PausedNoteCommit> {
	const state = noteCommitStates.get(note.id) ?? null;
	if (!state) return { expectedUpdatedAt: note.updatedAt, state: null };
	state.paused = true;
	window.clearTimeout(state.idleTimer);
	window.clearTimeout(state.intervalTimer);
	state.idleTimer = 0;
	state.intervalTimer = 0;
	while (state.active) await state.active;
	return { expectedUpdatedAt: state.expectedUpdatedAt, state };
}

export function resumePausedNoteCommit(handle: PausedNoteCommit): void {
	const { state } = handle;
	if (!state) return;
	state.paused = false;
	if (state.pending) {
		noteCommitStates.set(state.note.id, state);
		if (!state.blocked) scheduleNoteCommit(state);
	} else if (!state.active && !state.inflight && state.status === 'synced') {
		// An in-flight save can settle while deletion is waiting. If DELETE then
		// fails there is no deferred draft to resume, so retaining this state would
		// keep both the Note and its full NotePage alive for the session.
		if (noteCommitStates.get(state.note.id) === state) noteCommitStates.delete(state.note.id);
		confirmedMutationNotes.add(state.note.id);
		pruneConfirmedMutationEpochs();
	}
}

export async function flushNoteCommit(noteId: string): Promise<void> {
	const state = noteCommitStates.get(noteId);
	if (!state) return;
	persistNoteOutbox(true);
	window.clearTimeout(state.idleTimer);
	window.clearTimeout(state.intervalTimer);
	state.idleTimer = 0;
	state.intervalTimer = 0;
	while (state.active || state.pending) {
		if (noteSessionEnding || state.paused || noteCommitStates.get(noteId) !== state) break;
		if (state.active) {
			if (!(await state.active)) break;
			continue;
		}
		if (state.blocked) break;
		if (!(await savePendingNote(state))) break;
	}
}

export async function flushAllNoteCommits(): Promise<void> {
	if (noteSessionEnding) return;
	// Unload/background handlers cannot wait for asynchronous network requests.
	// Persist the full recovery snapshot before yielding, including blocked edits.
	persistNoteOutbox(true);
	persistNotePages(true);
	await mapConcurrent([...noteCommitStates.keys()], 4, async (noteId) => {
		if (!noteSessionEnding) await flushNoteCommit(noteId);
	});
}

/** Stop every deferred writer before account storage is removed during logout. */
export function prepareNotesForSessionEnd(): void {
	noteSessionEnding = true;
	resetNotesStore();
	pendingNoteNetworkOps = 0;
	cancelPendingNotePagePersistence();
	for (const state of noteCommitStates.values()) {
		window.clearTimeout(state.idleTimer);
		window.clearTimeout(state.intervalTimer);
		state.pending = null;
		state.blocked = true;
	}
	noteCommitStates.clear();
	noteMutationFieldEpochs.clear();
	confirmedMutationNotes.clear();
	activeSyncSnapshotEpochs.clear();
	discardNoteOutbox();
}

/** Login can complete without reloading the document. Old states remain invalidated. */
export function resumeNotesForSession(): void {
	if (!noteSessionEnding) prepareNotesForSessionEnd();
	noteSessionEnding = false;
}

export function discardNoteCommit(noteId: string): void {
	const state = noteCommitStates.get(noteId);
	if (!state) return;
	window.clearTimeout(state.idleTimer);
	window.clearTimeout(state.intervalTimer);
	state.pending = null;
	noteCommitStates.delete(noteId);
	noteMutationFieldEpochs.delete(noteId);
	confirmedMutationNotes.delete(noteId);
	noteOutbox.delete(noteId);
	persistNoteOutbox(true);
}
