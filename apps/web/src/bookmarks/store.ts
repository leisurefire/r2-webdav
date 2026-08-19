import type { BookmarkHub } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { errorMessage, toast } from '../shell';
import { trySetLocalStorage } from '../utils/storage';

export let bookmarkHub: BookmarkHub | null = null;
export let bookmarkLoadError: string | null = null;
export function setBookmarkHub(next: BookmarkHub | null): void {
	bookmarkHub = next;
}
export let bookmarkChecked = localStorage.getItem('r2_bookmarks_checked') === '1';
export function setBookmarkChecked(next: boolean): void {
	bookmarkChecked = next;
}

export function readBookmarkCache(): BookmarkHub | null {
	try {
		return JSON.parse(localStorage.getItem('r2_bookmarks_cache') ?? 'null') as BookmarkHub | null;
	} catch {
		return null;
	}
}

export function cacheBookmarks(value: BookmarkHub | null): void {
	setBookmarkHub(value);
	setBookmarkChecked(true);
	trySetLocalStorage('r2_bookmarks_checked', '1');
	if (value) trySetLocalStorage('r2_bookmarks_cache', JSON.stringify(value));
	else localStorage.removeItem('r2_bookmarks_cache');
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
