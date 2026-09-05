/** @vitest-environment jsdom */

import type { BookmarkHub } from '@r2-webdav/shared-types';
import type { SessionLifecycleListener } from '../api/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as files from './files';
import * as calendar from './calendar';
import * as bookmarks from '../bookmarks/store';
import { bookmarkFolderTree } from './bookmarks';
import { api } from '../api/client';
import { installSessionEndHandling } from '../sessionLifecycle';

beforeEach(() => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

const hub: BookmarkHub = {
	version: '1',
	uniqueId: 'old-account',
	nodes: [{ id: 'old-link', title: 'Previous account', url: 'https://example.com', dateModified: 0 }],
};

it('resets loaded page caches and ignores a previous session bookmark response', async () => {
	files.cacheFiles({ path: 'private', entries: [] });
	calendar.calendarCache.calendars = [{ id: 'old', displayName: 'Old', color: '#000000', ctag: '1' }];
	bookmarks.cacheBookmarks(hub);
	expect(bookmarkFolderTree().allLinks).toHaveLength(1);
	let finish!: (value: BookmarkHub) => void;
	vi.spyOn(api, 'bookmarks').mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const oldRequest = bookmarks.pullBookmarks(true);
	let listener!: SessionLifecycleListener;
	const stop = installSessionEndHandling({
		listen: (value) => {
			listener = value;
			return () => {};
		},
		prepare() {},
		clear: async () => {},
		redirect() {},
	});
	listener.started?.();
	expect(files.fileCacheStats()).toEqual({ directories: 0, entries: 0, characters: 0 });
	expect(files.cachedFiles('private')).toBeNull();
	expect(calendar.calendarCache.calendars).toBeNull();
	expect(bookmarks.bookmarkHub).toBeNull();
	expect(bookmarks.bookmarkChecked).toBe(false);
	expect(bookmarkFolderTree().allLinks).toEqual([]);
	finish(hub);
	await oldRequest;
	expect(bookmarks.bookmarkHub).toBeNull();
	expect(localStorage.getItem('r2_bookmarks_cache')).toBeNull();
	stop();
});

it('keeps the newest bookmark refresh when responses finish out of order', async () => {
	let finishOld!: (value: BookmarkHub) => void;
	vi.spyOn(api, 'bookmarks')
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishOld = resolve;
				}),
		)
		.mockResolvedValueOnce({ ...hub, uniqueId: 'newest' });
	const oldRequest = bookmarks.pullBookmarks(true);
	await bookmarks.pullBookmarks(true);
	finishOld(hub);
	await oldRequest;
	expect(bookmarks.bookmarkHub?.uniqueId).toBe('newest');
});
