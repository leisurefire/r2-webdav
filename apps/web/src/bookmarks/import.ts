import { api, ApiError } from '../api/client';
import { isTestSession, MAX_LOCAL_FILE_BYTES } from '../api/localTestAccount';
import { bookmarksText } from '../i18n/bookmarks';
import { confirmAction } from '../shell';
import { BOOKMARK_FILE, MAX_BOOKMARK_BYTES, parseBackup } from './backup';
import { cacheBookmarks } from './store';

export async function importBookmarkFile(file: File, isCurrent: () => boolean): Promise<boolean> {
	const limit = isTestSession() ? MAX_LOCAL_FILE_BYTES : MAX_BOOKMARK_BYTES;
	if (file.size > limit) throw new Error(bookmarksText('limit', { limit: limit / 1024 / 1024 }));
	const bytes = await file.arrayBuffer();
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw new Error(bookmarksText('invalid'));
	}
	const hub = parseBackup(text);
	if (!isCurrent()) return false;
	let etag: string | undefined;
	try {
		etag = (await api.fileInfo(BOOKMARK_FILE)).etag;
	} catch (error) {
		if (!(error instanceof ApiError && error.status === 404)) throw error;
	}
	if (!isCurrent()) return false;
	const confirmed = await confirmAction(
		bookmarksText(etag ? 'replace' : 'confirm'),
		bookmarksText(etag ? 'replaceHint' : 'confirmHint', { name: file.name }),
		bookmarksText(etag ? 'replaceAction' : 'import'),
		etag ? 'danger' : 'primary',
	);
	if (!confirmed || !isCurrent()) return false;
	try {
		// Retain extension-specific fields in the file. Only the UI uses the normalized tree.
		await api.saveTextFile(BOOKMARK_FILE, text, 'application/json', etag);
	} catch (error) {
		if (error instanceof ApiError && [409, 412].includes(error.status)) throw new Error(bookmarksText('changed'));
		throw error;
	}
	if (!isCurrent()) return false;
	cacheBookmarks(hub);
	document.dispatchEvent(new Event('truespace:bookmark-imported'));
	return true;
}
