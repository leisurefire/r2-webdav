/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it('marks the current breadcrumb and exposes determinate upload progress', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	document.body.innerHTML = '<div id="app"></div>';
	const { breadcrumbMarkup, uploadStatusMarkup } = await import('./files');
	const container = document.createElement('div');
	container.innerHTML = `${breadcrumbMarkup('Documents/Reports')}${uploadStatusMarkup({
		targetPath: 'Documents',
		names: ['a.txt', 'b.txt'],
		progress: [1, 0.5],
		finished: 1,
		errors: [],
	})}`;

	expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Reports');
	expect(container.querySelector('.crumb-separator')?.getAttribute('aria-hidden')).toBe('true');
	const progress = container.querySelector('[role="progressbar"]');
	expect(progress?.getAttribute('aria-valuenow')).toBe('75');
	expect(progress?.getAttribute('aria-valuemax')).toBe('100');
});

it('keeps file caches usable when storage is denied and rejects malformed cached entries', async () => {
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
	const { cachedFiles, cacheFiles, normalizeCachedFileListing } = await import('./files');
	const listing = {
		path: 'storage-denied',
		entries: [
			{
				name: 'readme.txt',
				path: 'storage-denied/readme.txt',
				type: 'file' as const,
				size: 12,
				modifiedAt: new Date(0).toISOString(),
				etag: 'etag',
			},
		],
	};
	expect(() => cacheFiles(listing)).not.toThrow();
	expect(cachedFiles(listing.path)).toEqual(listing);
	expect(cachedFiles('not-cached')).toBeNull();
	expect(normalizeCachedFileListing({ path: 'bad', entries: [{ type: 'file', size: -1 }] }, 'bad')).toBeNull();
});
