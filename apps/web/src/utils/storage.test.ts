import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from './storage';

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
});
