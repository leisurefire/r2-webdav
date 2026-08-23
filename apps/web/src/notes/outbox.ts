import { isUuid, type Note } from '@r2-webdav/shared-types';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';

export type NoteChanges = Partial<Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId'>>;

export const NOTE_OUTBOX_KEY = 'r2_notes_outbox_v1';
export interface StoredNoteMutation {
	id: string;
	changes: NoteChanges;
	updatedAt: string;
	attempts: number;
	nextAttemptAt: number;
}
export const noteOutbox = new Map<string, StoredNoteMutation>();

export function parseStoredNoteOutbox(value: string | null): StoredNoteMutation[] {
	try {
		const stored = JSON.parse(value ?? '[]') as unknown;
		if (!Array.isArray(stored)) return [];
		return stored.flatMap((item) => {
			if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
			const record = item as Record<string, unknown>;
			if (!isUuid(record.id) || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt)))
				return [];
			if (!record.changes || typeof record.changes !== 'object' || Array.isArray(record.changes)) return [];
			const rawChanges = record.changes as Record<string, unknown>;
			const changes: NoteChanges = {};
			if (typeof rawChanges.title === 'string') changes.title = rawChanges.title.slice(0, 200);
			if (typeof rawChanges.content === 'string') changes.content = rawChanges.content.slice(0, 2 * 1024 * 1024);
			if (typeof rawChanges.pinned === 'boolean') changes.pinned = rawChanges.pinned;
			if (typeof rawChanges.archived === 'boolean') changes.archived = rawChanges.archived;
			if (rawChanges.folderId === null || typeof rawChanges.folderId === 'string')
				changes.folderId = rawChanges.folderId;
			if (!Object.keys(changes).length) return [];
			return [
				{
					id: record.id,
					changes,
					updatedAt: record.updatedAt,
					attempts:
						typeof record.attempts === 'number' && Number.isSafeInteger(record.attempts) && record.attempts >= 0
							? record.attempts
							: 0,
					nextAttemptAt:
						typeof record.nextAttemptAt === 'number' && Number.isFinite(record.nextAttemptAt)
							? record.nextAttemptAt
							: Number.POSITIVE_INFINITY,
				},
			];
		});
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
export function persistNoteOutbox(immediate = false): void {
	if (outboxPersistTimer) {
		window.clearTimeout(outboxPersistTimer);
		outboxPersistTimer = 0;
	}
	const write = () => {
		if (noteOutbox.size) trySetLocalStorage(NOTE_OUTBOX_KEY, JSON.stringify([...noteOutbox.values()]));
		else tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
	};
	if (immediate) write();
	// Debounce the hot path (typing); transitions that add/remove entries flush immediately.
	else outboxPersistTimer = window.setTimeout(write, 1_000);
}

export function discardNoteOutbox(): void {
	if (outboxPersistTimer) {
		window.clearTimeout(outboxPersistTimer);
		outboxPersistTimer = 0;
	}
	noteOutbox.clear();
	tryRemoveLocalStorage(NOTE_OUTBOX_KEY);
}
