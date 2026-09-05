/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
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
	const { cachedFiles, cacheFiles, normalizeCachedFileListing, validFileName } = await import('./files');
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
	expect(
		normalizeCachedFileListing(
			{ ...listing, entries: [{ ...listing.entries[0], name: '../escape', path: 'escape' }] },
			listing.path,
		),
	).toBeNull();
	expect(
		normalizeCachedFileListing(
			{ ...listing, entries: [{ ...listing.entries[0], path: 'different/readme.txt' }] },
			listing.path,
		),
	).toBeNull();
	expect(
		normalizeCachedFileListing({ ...listing, entries: [listing.entries[0], { ...listing.entries[0] }] }, listing.path),
	).toBeNull();
	expect(validFileName(`bad${String.fromCharCode(0x80)}.txt`)).toBe(false);
	expect(validFileName('界'.repeat(86))).toBe(false);
	expect(
		normalizeCachedFileListing(
			{
				path: 'bad',
				entries: [{ ...listing.entries[0], name: '界'.repeat(86), path: `bad/${'界'.repeat(86)}` }],
			},
			'bad',
		),
	).toBeNull();
	expect(
		normalizeCachedFileListing(
			{ path: Array(5).fill('a'.repeat(250)).join('/'), entries: [] },
			Array(5).fill('a'.repeat(250)).join('/'),
		),
	).toBeNull();
});

it('sandboxes PDF blob previews without script or same-origin capabilities', async () => {
	const { pdfPreviewMarkup } = await import('./files');
	const container = document.createElement('div');
	container.innerHTML = pdfPreviewMarkup('blob:https://example.test/id', 'report.pdf');
	const frame = container.querySelector<HTMLIFrameElement>('iframe')!;
	expect(frame.hasAttribute('sandbox')).toBe(true);
	expect(frame.getAttribute('sandbox')).toBe('');
	expect(frame.getAttribute('src')).toBe('blob:https://example.test/id');
});

it('revokes a sandboxed PDF object URL when its preview closes', async () => {
	Object.defineProperties(HTMLDialogElement.prototype, {
		showModal: {
			configurable: true,
			value() {
				this.setAttribute('open', '');
			},
		},
		close: {
			configurable: true,
			value() {
				this.removeAttribute('open');
				this.dispatchEvent(new Event('close'));
			},
		},
	});
	const createObjectURL = vi.fn(() => 'blob:https://example.test/pdf');
	const revokeObjectURL = vi.fn();
	const NativeUrl = URL;
	class StubUrl extends NativeUrl {
		static createObjectURL = createObjectURL;
		static revokeObjectURL = revokeObjectURL;
	}
	vi.stubGlobal('URL', StubUrl);
	const { api } = await import('../api/client');
	vi.spyOn(api, 'previewFile').mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }));
	const { openFilePreview } = await import('./files');
	await openFilePreview({
		name: 'report.pdf',
		path: 'report.pdf',
		type: 'file',
		size: 3,
		contentType: 'application/pdf',
		modifiedAt: new Date(0).toISOString(),
		etag: 'etag',
	});
	const dialog = document.querySelector<HTMLDialogElement>('.file-preview-dialog')!;
	expect(dialog.querySelector('iframe')?.hasAttribute('sandbox')).toBe(true);
	(dialog.querySelector('[data-preview-close]') as HTMLButtonElement).click();
	await Promise.resolve();
	expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://example.test/pdf');
});

it('evicts directory listings by total entry weight as well as directory count', async () => {
	const stored = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => stored.set(key, value),
		removeItem: (key: string) => stored.delete(key),
	});
	const { cachedFiles, cacheFiles, fileCacheStats, MAX_FILE_CACHE_TOTAL_LISTING_ENTRIES } = await import('./files');
	for (let directory = 0; directory < 5; directory += 1) {
		const path = `bulk-${directory}`;
		cacheFiles({
			path,
			entries: Array.from({ length: 5_000 }, (_, index) => ({
				name: `${index}.txt`,
				path: `${path}/${index}.txt`,
				type: 'file' as const,
				size: index,
				modifiedAt: new Date(0).toISOString(),
				etag: `${index}`,
			})),
		});
	}
	const stats = fileCacheStats();
	expect(stats.entries).toBeLessThanOrEqual(MAX_FILE_CACHE_TOTAL_LISTING_ENTRIES);
	expect(cachedFiles('bulk-0')).toBeNull();
});

it('retains edits made while a text save is pending and submits them with the new etag', async () => {
	Object.defineProperties(HTMLDialogElement.prototype, {
		showModal: {
			configurable: true,
			value() {
				this.setAttribute('open', '');
			},
		},
		close: {
			configurable: true,
			value() {
				this.dispatchEvent(new Event('close'));
			},
		},
	});
	const { api } = await import('../api/client');
	vi.spyOn(api, 'previewFile').mockResolvedValue({ text: async () => 'Initial' } as Blob);
	let completeSave!: (etag: string) => void;
	const save = vi
		.spyOn(api, 'saveTextFile')
		.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					completeSave = resolve;
				}),
		)
		.mockResolvedValue('third-etag');
	const { openFilePreview } = await import('./files');
	await openFilePreview({
		name: 'text.txt',
		path: 'text.txt',
		type: 'file',
		size: 7,
		contentType: 'text/plain',
		modifiedAt: new Date(0).toISOString(),
		etag: 'first-etag',
	});
	const dialog = document.querySelector<HTMLDialogElement>('.file-preview-dialog')!;
	const source = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
	const button = dialog.querySelector<HTMLButtonElement>('[data-file-save]')!;
	source.value = 'Submitted';
	source.dispatchEvent(new Event('input'));
	button.click();
	source.value = 'Newer edit';
	source.dispatchEvent(new Event('input'));
	completeSave('second-etag');
	await vi.waitFor(() => expect(button.disabled).toBe(false));
	const beforeUnload = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(beforeUnload);
	expect(beforeUnload.defaultPrevented).toBe(true);
	expect(save).toHaveBeenNthCalledWith(1, 'text.txt', 'Submitted', 'text/plain', 'first-etag');
	button.click();
	await vi.waitFor(() => expect(button.disabled).toBe(false));
	expect(save).toHaveBeenNthCalledWith(2, 'text.txt', 'Newer edit', 'text/plain', 'second-etag');
	const savedBeforeUnload = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(savedBeforeUnload);
	expect(savedBeforeUnload.defaultPrevented).toBe(false);
	dialog.close();
});
