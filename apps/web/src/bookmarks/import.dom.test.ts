/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as shell from '../shell';
import { api, ApiError } from '../api/client';
import { BOOKMARK_FILE, MAX_BOOKMARK_BYTES } from './backup';
import { importBookmarkFile } from './import';
import { bookmarkHub, cacheBookmarks, invalidateBookmarkFile, needsBookmarkRefresh, pullBookmarks } from './store';

const data = {
	version: '1',
	uniqueId: 'demo',
	nodes: [{ id: '1', title: 'Example', url: 'https://example.org', dateModified: 0 }],
};
const source = JSON.stringify({ ...data, extra: { label: 'keep extension metadata' } });
const file = (value = source) =>
	({
		name: 'backup.json',
		size: value.length,
		arrayBuffer: async () => new TextEncoder().encode(value).buffer,
	}) as File;
const active = () => true;
const info = { etag: 'old', downloadUrl: '', size: 1, contentType: 'application/json' };
beforeEach(() => {
	vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
	vi.spyOn(shell, 'confirmAction').mockResolvedValue(true);
	vi.spyOn(api, 'fileInfo').mockResolvedValue(info);
	vi.spyOn(api, 'saveTextFile').mockResolvedValue('new');
});
afterEach(() => {
	invalidateBookmarkFile(BOOKMARK_FILE);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('validates the full backup before fetching metadata or requesting a write', async () => {
	for (const broken of ['{', '{}', JSON.stringify({ ...data, nodes: [{ title: 'bad' }] })])
		await expect(importBookmarkFile(file(broken), active)).rejects.toThrow();
	await expect(importBookmarkFile({ ...file(), size: MAX_BOOKMARK_BYTES + 1 } as File, active)).rejects.toThrow();
	expect(api.fileInfo).not.toHaveBeenCalled();
	expect(shell.confirmAction).not.toHaveBeenCalled();
	expect(api.saveTextFile).not.toHaveBeenCalled();
});

it('uses conditional creation and preserves source metadata while caching normalized links', async () => {
	vi.mocked(api.fileInfo).mockRejectedValueOnce(new ApiError('missing', 404));
	const changed = vi.fn();
	document.addEventListener('truespace:bookmark-imported', changed, { once: true });
	expect(await importBookmarkFile(file(), active)).toBe(true);
	expect(api.fileInfo).toHaveBeenCalledWith(BOOKMARK_FILE);
	expect(shell.confirmAction).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		expect.any(String),
		'primary',
	);
	expect(api.saveTextFile).toHaveBeenCalledWith(BOOKMARK_FILE, source, 'application/json', undefined);
	expect(changed).toHaveBeenCalledOnce();
	expect(bookmarkHub).toEqual(data);
	expect(needsBookmarkRefresh()).toBe(false);
	invalidateBookmarkFile('other.json');
	expect(bookmarkHub).toEqual(data);
	invalidateBookmarkFile(BOOKMARK_FILE);
	expect(bookmarkHub).toBeNull();
	expect(needsBookmarkRefresh()).toBe(true);
});

it('retains the current backup on cancellation, session change, conflicted writes or failed metadata reads', async () => {
	const current = { ...data, uniqueId: 'current' };
	cacheBookmarks(current);
	vi.mocked(shell.confirmAction).mockResolvedValueOnce(false);
	expect(await importBookmarkFile(file(), active)).toBe(false);
	expect(shell.confirmAction).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		expect.any(String),
		'danger',
	);
	expect(
		await importBookmarkFile(
			file(),
			vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false),
		),
	).toBe(false);
	vi.mocked(api.fileInfo).mockRejectedValueOnce(new ApiError('offline', 0));
	await expect(importBookmarkFile(file(), active)).rejects.toThrow('offline');
	expect(api.saveTextFile).not.toHaveBeenCalled();
	vi.mocked(api.saveTextFile).mockRejectedValueOnce(new ApiError('changed', 412));
	await expect(importBookmarkFile(file(), active)).rejects.toThrow();
	expect(api.saveTextFile).toHaveBeenCalledExactlyOnceWith(BOOKMARK_FILE, source, 'application/json', 'old');
	expect(bookmarkHub).toEqual(current);
});

it('ignores earlier refreshes and checks fresh empty listings again after 30 seconds', async () => {
	const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
	let finish!: (value: null) => void;
	const read = vi
		.spyOn(api, 'bookmarks')
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValue(null);
	const old = pullBookmarks(true);
	await importBookmarkFile(file(), active);
	finish(null);
	await old;
	expect(bookmarkHub).toEqual(data);
	await pullBookmarks();
	expect(read).toHaveBeenCalledOnce();
	clock.mockReturnValue(30100);
	await pullBookmarks();
	expect(bookmarkHub).toBeNull();
	await pullBookmarks();
	expect(read).toHaveBeenCalledTimes(2);
});
