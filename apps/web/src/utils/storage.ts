/** Best-effort persistence for non-critical UI caches and preferences. */
let accountStorageWritesBlocked = false;

export function tryGetLocalStorage(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

export function trySetLocalStorage(key: string, value: string): boolean {
	if (accountStorageWritesBlocked && isAccountLocalStorageKey(key)) return false;
	try {
		localStorage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}

export function tryRemoveLocalStorage(key: string): boolean {
	try {
		localStorage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}

export const FILE_PREVIEW_CACHE_NAME = 'r2-file-previews-v1';

const ACCOUNT_LOCAL_STORAGE_KEYS = [
	'r2_session_token',
	'r2_local_test_session',
	'r2_local_test_data_v1',
	'r2_notes_outbox_v1',
	'r2_note_view_preferences',
	'r2_calendar_cache',
	'r2_calendar_sources',
	'r2_bookmarks_checked',
	'r2_bookmarks_cache',
] as const;

const ACCOUNT_LOCAL_STORAGE_PREFIXES = ['r2_files_', 'r2_notes_v3_', 'r2_markdown_migration_'] as const;

export function isAccountLocalStorageKey(key: string): boolean {
	return (
		(ACCOUNT_LOCAL_STORAGE_KEYS as readonly string[]).includes(key) ||
		ACCOUNT_LOCAL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
	);
}

export function resumeAccountLocalDataWrites(): void {
	accountStorageWritesBlocked = false;
}

/** Remove account-owned browser data while retaining device-level preferences. */
export async function clearAccountLocalData(): Promise<void> {
	accountStorageWritesBlocked = true;
	// Remove known keys even when a storage shim does not support enumeration.
	for (const key of ACCOUNT_LOCAL_STORAGE_KEYS) tryRemoveLocalStorage(key);
	try {
		for (let index = localStorage.length - 1; index >= 0; index -= 1) {
			const key = localStorage.key(index);
			if (key && isAccountLocalStorageKey(key)) tryRemoveLocalStorage(key);
		}
	} catch {
		// Storage can be disabled by browser policy; logout must still continue.
	}
	try {
		if (typeof caches !== 'undefined') await caches.delete(FILE_PREVIEW_CACHE_NAME);
	} catch {
		// Cache cleanup is best effort for browsers that block storage access.
	}
}
