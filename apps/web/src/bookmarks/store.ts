import { normalizeBookmarkHub, type BookmarkHub } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { errorMessage, toast } from '../shell';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';

export let bookmarkHub: BookmarkHub | null = null;
export let bookmarkLoadError: string | null = null;
export function setBookmarkHub(next: BookmarkHub | null): void {
	bookmarkHub = next;
}
export let bookmarkChecked = tryGetLocalStorage('r2_bookmarks_checked') === '1';
export function setBookmarkChecked(next: boolean): void {
	bookmarkChecked = next;
}

export const MAX_BOOKMARK_CACHE_BYTES = 5 * 1024 * 1024;

function bookmarkCacheFits(value: string): boolean {
	return (
		value.length <= MAX_BOOKMARK_CACHE_BYTES && new TextEncoder().encode(value).byteLength <= MAX_BOOKMARK_CACHE_BYTES
	);
}

export function readBookmarkCache(): BookmarkHub | null {
	const stored = tryGetLocalStorage('r2_bookmarks_cache');
	try {
		if (stored && !bookmarkCacheFits(stored)) {
			tryRemoveLocalStorage('r2_bookmarks_cache');
			return null;
		}
		const normalized = normalizeBookmarkHub(JSON.parse(stored ?? 'null'));
		if (stored && !normalized) tryRemoveLocalStorage('r2_bookmarks_cache');
		return normalized;
	} catch {
		tryRemoveLocalStorage('r2_bookmarks_cache');
		return null;
	}
}

export function cacheBookmarks(value: BookmarkHub | null): void {
	setBookmarkHub(value);
	setBookmarkChecked(true);
	trySetLocalStorage('r2_bookmarks_checked', '1');
	if (value) {
		const serialized = JSON.stringify(value);
		if (!bookmarkCacheFits(serialized) || !trySetLocalStorage('r2_bookmarks_cache', serialized))
			tryRemoveLocalStorage('r2_bookmarks_cache');
	} else tryRemoveLocalStorage('r2_bookmarks_cache');
}

export async function pullBookmarks(force = false): Promise<void> {
	if (!force && bookmarkChecked) return;
	try {
		cacheBookmarks(await api.bookmarks());
		bookmarkLoadError = null;
	} catch (error) {
		bookmarkLoadError = errorMessage(error);
		if (force) toast(errorMessage(error));
	}
}

setBookmarkHub(readBookmarkCache());
