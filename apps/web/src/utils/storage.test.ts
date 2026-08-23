import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	clearAccountLocalData,
	FILE_PREVIEW_CACHE_NAME,
	resumeAccountLocalDataWrites,
	tryGetLocalStorage,
	tryRemoveLocalStorage,
	trySetLocalStorage,
} from './storage';

describe('best-effort browser storage', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('keeps startup and preference updates usable when storage access is denied', () => {
		vi.stubGlobal('localStorage', {
			getItem: () => {
				throw new DOMException('Access denied', 'SecurityError');
			},
			setItem: () => {
				throw new DOMException('Access denied', 'SecurityError');
			},
			removeItem: () => {
				throw new DOMException('Access denied', 'SecurityError');
			},
		});

		expect(tryGetLocalStorage('preference')).toBeNull();
		expect(trySetLocalStorage('preference', 'value')).toBe(false);
		expect(tryRemoveLocalStorage('preference')).toBe(false);
	});

	it('clears account data and previews while retaining device preferences', async () => {
		resumeAccountLocalDataWrites();
		const values = new Map<string, string>([
			['r2_session_token', 'secret'],
			['r2_local_test_data_v1', '{"notes":[]}'],
			['r2_files_root', '{"entries":[]}'],
			['r2_files_root_time', '1'],
			['r2_notes_v3_active_all', '{"items":[]}'],
			['r2_notes_outbox_v1', '[{"content":"draft"}]'],
			['r2_calendar_cache', '{"events":[]}'],
			['r2_bookmarks_cache', '{"roots":[]}'],
			['r2_markdown_migration_path_etag', '{"created":true}'],
			['r2_locale', 'zh'],
			['r2_sidebar_collapsed', '1'],
			['unrelated_key', 'keep'],
		]);
		vi.stubGlobal('localStorage', {
			get length() {
				return values.size;
			},
			key: (index: number) => [...values.keys()][index] ?? null,
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key),
		});
		const deleteCache = vi.fn(async () => true);
		vi.stubGlobal('caches', { delete: deleteCache });

		await clearAccountLocalData();

		expect([...values]).toEqual([
			['r2_locale', 'zh'],
			['r2_sidebar_collapsed', '1'],
			['unrelated_key', 'keep'],
		]);
		expect(deleteCache).toHaveBeenCalledWith(FILE_PREVIEW_CACHE_NAME);
		expect(trySetLocalStorage('r2_calendar_cache', 'stale')).toBe(false);
		expect(trySetLocalStorage('r2_locale', 'en')).toBe(true);
	});
});
