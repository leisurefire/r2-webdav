import type { NotePage } from '@r2-webdav/shared-types';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { archivedNotesData, notesData, validatedNotePages } from './store';
import { MAX_NOTE_CACHE_CHARACTERS, normalizeNotePage } from './validation';

export function noteFolderCachePart(folderId: string | null | undefined): string {
	return folderId === undefined ? 'all' : folderId === null ? 'root' : encodeURIComponent(folderId);
}

export function noteCacheKey(archived = false, folderId: string | null | undefined = undefined): string {
	return `r2_notes_v3_${archived ? 'archived' : 'active'}_${noteFolderCachePart(folderId)}`;
}

export function cacheNotes(data: NotePage, archived = false, folderId: string | null | undefined = undefined): void {
	const key = noteCacheKey(archived, folderId);
	const serialized = JSON.stringify(data);
	if (serialized.length > MAX_NOTE_CACHE_CHARACTERS || !trySetLocalStorage(key, serialized)) tryRemoveLocalStorage(key);
}

export function invalidateNoteCaches(): void {
	try {
		for (let index = localStorage.length - 1; index >= 0; index -= 1) {
			const key = localStorage.key(index);
			if (key?.startsWith('r2_notes_v3_')) tryRemoveLocalStorage(key);
		}
	} catch {
		// In-memory validation still needs to reset when storage is unavailable.
	}
	validatedNotePages.clear();
}

let notePagePersistTimer = 0;

export function persistNotePages(immediate = false): void {
	if (notePagePersistTimer) {
		window.clearTimeout(notePagePersistTimer);
		notePagePersistTimer = 0;
	}
	const write = () => {
		notePagePersistTimer = 0;
		if (notesData) cacheNotes(notesData, false);
		if (archivedNotesData) cacheNotes(archivedNotesData, true, undefined);
	};
	if (immediate) write();
	else notePagePersistTimer = window.setTimeout(write, 1_000);
}

export function cancelPendingNotePagePersistence(): void {
	if (!notePagePersistTimer) return;
	window.clearTimeout(notePagePersistTimer);
	notePagePersistTimer = 0;
}

export function cachedNotes(archived = false, folderId: string | null | undefined = undefined): NotePage | null {
	const key = noteCacheKey(archived, folderId);
	try {
		const stored = tryGetLocalStorage(key);
		if (stored === null) return null;
		if (stored.length > MAX_NOTE_CACHE_CHARACTERS) {
			tryRemoveLocalStorage(key);
			return null;
		}
		const normalized = normalizeNotePage(JSON.parse(stored) as unknown);
		if (!normalized) tryRemoveLocalStorage(key);
		return normalized;
	} catch {
		tryRemoveLocalStorage(key);
		return null;
	}
}
