import { normalizeBookmarkHub, type BookmarkHub } from '@r2-webdav/shared-types';
import { api, ApiError } from '../api/client';
import { BOOKMARK_FILE, MAX_BOOKMARK_BYTES } from './backup';
import { bookmarksText } from '../i18n/bookmarks';
import { errorMessage, toast } from '../shell';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { registerSessionDataReset } from '../sessionLifecycle';

export let bookmarkHub: BookmarkHub | null = null;
export let bookmarkLoadError: string | null = null;
let bookmarkPullRequest = 0;
let hydrated = false;
let checkedAt: number | undefined;
const RECHECK_MS = 30_000;

export function hydrateBookmarks(): void {
	if (hydrated) return;
	hydrated = true;
	setBookmarkHub(readBookmarkCache());
}

export function needsBookmarkRefresh(): boolean {
	return checkedAt === undefined || Date.now() < checkedAt || Date.now() - checkedAt >= RECHECK_MS;
}

function resetBookmarks(): void {
	bookmarkPullRequest += 1;
	checkedAt = undefined;
	hydrated = true;
	bookmarkHub = null;
	bookmarkLoadError = null;
	bookmarkChecked = false;
	tryRemoveLocalStorage('r2_bookmarks_cache');
	tryRemoveLocalStorage('r2_bookmarks_checked');
}
registerSessionDataReset(resetBookmarks);

export function invalidateBookmarkFile(...paths: string[]): void {
	if (!paths.includes(BOOKMARK_FILE)) return;
	resetBookmarks();
	if (typeof document !== 'undefined') document.dispatchEvent(new Event('truespace:bookmark-file-changed'));
}

export function setBookmarkHub(next: BookmarkHub | null): void {
	bookmarkHub = next;
}
export let bookmarkChecked = tryGetLocalStorage('r2_bookmarks_checked') === '1';
export function setBookmarkChecked(next: boolean): void {
	bookmarkChecked = next;
}

export const MAX_BOOKMARK_CACHE_BYTES = MAX_BOOKMARK_BYTES;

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
	bookmarkPullRequest += 1;
	hydrated = true;
	checkedAt = Date.now();
	bookmarkLoadError = null;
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
	if (!force && !needsBookmarkRefresh()) return;
	const request = ++bookmarkPullRequest;
	try {
		const result = await api.bookmarks();
		if (request !== bookmarkPullRequest) return;
		cacheBookmarks(result);
	} catch (error) {
		if (request !== bookmarkPullRequest) return;
		bookmarkLoadError =
			error instanceof ApiError && error.status === 400 ? bookmarksText('invalid') : errorMessage(error);
		if (force) toast(bookmarkLoadError);
	}
}
