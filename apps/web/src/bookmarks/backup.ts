import { normalizeBookmarkHub, type BookmarkHub } from '@r2-webdav/shared-types';
import { bookmarksText } from '../i18n/bookmarks';

export const BOOKMARK_FILE = 'bookmarkhub.json';
export const MAX_BOOKMARK_BYTES = 5 * 1024 * 1024;

export function parseBackup(text: string): BookmarkHub {
	let hub: BookmarkHub | null = null;
	try {
		hub = normalizeBookmarkHub(JSON.parse(text));
	} catch {
		// Give malformed JSON and invalid trees the same actionable message.
	}
	if (!hub) throw new Error(bookmarksText('invalid'));
	return hub;
}
