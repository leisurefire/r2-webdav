import { isUuid, type Note } from '@r2-webdav/shared-types';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { noteMutationRequestFits, validNoteLabel } from './validation';

export type NoteChanges = Partial<Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId'>>;

export const NOTE_OUTBOX_KEY = 'r2_notes_outbox_v1';
export const MAX_NOTE_OUTBOX_ENTRIES = 1_000;
export const MAX_NOTE_OUTBOX_CHARACTERS = 4 * 1024 * 1024;
const MAX_NOTE_OUTBOX_INPUT_CHARACTERS = 2 * MAX_NOTE_OUTBOX_CHARACTERS;
export interface StoredNoteMutation {
	id: string;
	changes: NoteChanges;
	expectedUpdatedAt: string;
	updatedAt: string;
	attempts: number;
	nextAttemptAt: number;
}
export const noteOutbox = new Map<string, StoredNoteMutation>();

function newestMutationsWithinBudget(values: Iterable<StoredNoteMutation>): StoredNoteMutation[] {
	const sorted = [...values].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
	const kept: StoredNoteMutation[] = [];
	let serializedCharacters = 2;
	for (const item of sorted) {
		if (kept.length >= MAX_NOTE_OUTBOX_ENTRIES) break;
		const itemCharacters = JSON.stringify(item).length + (kept.length ? 1 : 0);
		if (serializedCharacters + itemCharacters > MAX_NOTE_OUTBOX_CHARACTERS) continue;
		kept.push(item);
		serializedCharacters += itemCharacters;
	}
	return kept;
}

export function parseStoredNoteOutbox(value: string | null): StoredNoteMutation[] {
	try {
		if (value && value.length > MAX_NOTE_OUTBOX_INPUT_CHARACTERS) return [];
		const stored = JSON.parse(value ?? '[]') as unknown;
		if (!Array.isArray(stored)) return [];
		if (stored.length > 2 * MAX_NOTE_OUTBOX_ENTRIES) return [];
		const normalized = new Map<string, StoredNoteMutation>();
		for (const item of stored) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
			const record = item as Record<string, unknown>;
			if (!isUuid(record.id) || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt)))
				continue;
			if (!record.changes || typeof record.changes !== 'object' || Array.isArray(record.changes)) continue;
			const rawChanges = record.changes as Record<string, unknown>;
			const changes: NoteChanges = {};
			if (validNoteLabel(rawChanges.title, 200)) changes.title = rawChanges.title;
			if (typeof rawChanges.content === 'string' && rawChanges.content.length <= 2 * 1024 * 1024)
				changes.content = rawChanges.content;
			if (typeof rawChanges.pinned === 'boolean') changes.pinned = rawChanges.pinned;
			if (typeof rawChanges.archived === 'boolean') changes.archived = rawChanges.archived;
			if (rawChanges.folderId === null || isUuid(rawChanges.folderId)) changes.folderId = rawChanges.folderId;
			const expectedUpdatedAt =
				typeof record.expectedUpdatedAt === 'string' && Number.isFinite(Date.parse(record.expectedUpdatedAt))
					? record.expectedUpdatedAt
					: record.updatedAt;
			if (!Object.keys(changes).length || !noteMutationRequestFits({ ...changes, expectedUpdatedAt })) continue;
			const mutation: StoredNoteMutation = {
				id: record.id,
				changes,
				expectedUpdatedAt,
				updatedAt: record.updatedAt,
				attempts:
					typeof record.attempts === 'number' && Number.isSafeInteger(record.attempts) && record.attempts >= 0
						? record.attempts
						: 0,
				nextAttemptAt:
					typeof record.nextAttemptAt === 'number' && Number.isFinite(record.nextAttemptAt)
						? record.nextAttemptAt
						: Number.POSITIVE_INFINITY,
			};
			const existing = normalized.get(record.id);
			if (!existing || Date.parse(mutation.updatedAt) > Date.parse(existing.updatedAt))
				normalized.set(record.id, mutation);
		}
		return newestMutationsWithinBudget(normalized.values());
	} catch {
		return [];
	}
}

const storedNoteOutbox = tryGetLocalStorage(NOTE_OUTBOX_KEY);
const restoredNoteOutbox = parseStoredNoteOutbox(storedNoteOutbox);
for (const item of restoredNoteOutbox) noteOutbox.set(item.id, item);
if (storedNoteOutbox && storedNoteOutbox !== '[]' && restoredNoteOutbox.length === 0) {
	tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
}

let outboxPersistTimer = 0;
let outboxMaxWaitTimer = 0;
export function persistNoteOutbox(immediate = false): void {
	if (outboxPersistTimer) {
		window.clearTimeout(outboxPersistTimer);
		outboxPersistTimer = 0;
	}
	const write = () => {
		window.clearTimeout(outboxPersistTimer);
		window.clearTimeout(outboxMaxWaitTimer);
		outboxPersistTimer = 0;
		outboxMaxWaitTimer = 0;
		if (noteOutbox.size) {
			const values = newestMutationsWithinBudget(noteOutbox.values());
			if (values.length < noteOutbox.size)
				console.warn('Only the newest note drafts that fit the bounded recovery outbox were retained.');
			// The recovery snapshot has a storage budget; the live queue contains
			// unsynced work and must survive snapshot eviction/quota failures.
			if (!values.length) {
				tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
				return;
			}
			const serialized = JSON.stringify(values);
			if (trySetLocalStorage(NOTE_OUTBOX_KEY, serialized)) return;
			// Browser quotas vary. Find the largest newest prefix that can be
			// persisted in O(log n) attempts instead of abandoning every draft.
			let low = 1;
			let high = values.length - 1;
			let persisted = 0;
			while (low <= high) {
				const middle = Math.floor((low + high) / 2);
				if (trySetLocalStorage(NOTE_OUTBOX_KEY, JSON.stringify(values.slice(0, middle)))) {
					persisted = middle;
					low = middle + 1;
				} else high = middle - 1;
			}
			if (persisted > 0) {
				console.warn(`Only the ${persisted} newest note drafts fit in browser storage.`);
				return;
			}
			tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
			console.error('Browser storage could not persist the bounded note recovery outbox.');
		} else tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
	};
	if (immediate) write();
	// Debounce the hot path (typing); transitions that add/remove entries flush immediately.
	else {
		outboxPersistTimer = window.setTimeout(write, 1_000);
		// Continuous typing must also reach disk when network saves are failing.
		if (!outboxMaxWaitTimer) outboxMaxWaitTimer = window.setTimeout(write, 5_000);
	}
}

export function discardNoteOutbox(): void {
	window.clearTimeout(outboxMaxWaitTimer);
	outboxMaxWaitTimer = 0;
	if (outboxPersistTimer) {
		window.clearTimeout(outboxPersistTimer);
		outboxPersistTimer = 0;
	}
	noteOutbox.clear();
	tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
}
