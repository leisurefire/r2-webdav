/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FileEntry, FileListing } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { setLocale } from '../i18n';
import { chooseFileDestination } from './fileDestination';
import { renderFiles, cachedFiles } from './files';

const entry = (path: string, type: FileEntry['type'] = 'directory'): FileEntry => ({
	path,
	name: path.split('/').at(-1)!,
	type,
	size: 0,
	etag: 'version',
	modifiedAt: '2026-05-10T00:00:00Z',
});
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const press = (path: string) => button(`[data-destination-path="${path}"]`).click();
const submit = () => button('[data-destination-confirm]');
beforeEach(() => {
	setLocale('en');
	Object.defineProperties(HTMLDialogElement.prototype, {
		showModal: {
			configurable: true,
			value() {
				this.open = true;
			},
		},
		close: {
			configurable: true,
			value() {
				this.open = false;
				this.dispatchEvent(new Event('close'));
			},
		},
	});
});
afterEach(() => {
	document.body.replaceChildren();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
	vi.restoreAllMocks();
});

it('pages and filters destinations, omits the source, prevents collisions and confirms a nested path', async () => {
	const folders = [entry('Source'), ...Array.from({ length: 57 }, (_, i) => entry(`Folder ${i}`))];
	const result = chooseFileDestination(
		folders[0],
		async (path) => ({
			path,
			entries:
				path === '' ? folders : path === 'Folder 56' ? [entry('Folder 56/Source'), entry('Folder 56/Nested')] : [],
		}),
		() => true,
	);
	await Promise.resolve();
	expect(submit().disabled).toBe(true);
	expect(document.querySelectorAll('.destination-folder')).toHaveLength(50);
	button('[data-page-index="1"]').click();
	expect(document.querySelectorAll('.destination-folder')).toHaveLength(7);
	expect(document.querySelector('[data-destination-path="Source"]')).toBeNull();
	const filter = document.querySelector<HTMLInputElement>('.destination-filter')!;
	filter.value = 'folder 56';
	filter.dispatchEvent(new Event('input'));
	expect(document.querySelectorAll('.destination-folder')).toHaveLength(1);
	press('Folder 56');
	await Promise.resolve();
	expect(submit().disabled).toBe(true);
	expect(document.querySelector('.destination-status')?.textContent).toContain('name');
	press('Folder 56/Nested');
	await Promise.resolve();
	expect(submit().disabled).toBe(false);
	submit().click();
	await expect(result).resolves.toBe('Folder 56/Nested/Source');
});

it('ignores late reads and supports retry, path limits and cancellation', async () => {
	let finish!: (listing: FileListing) => void;
	const listing = { path: '', entries: [entry('A'), entry('B')] };
	const load = vi
		.fn<(path: string) => Promise<FileListing | null>>()
		.mockResolvedValueOnce(listing)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValueOnce(listing)
		.mockRejectedValueOnce(new Error('offline'))
		.mockResolvedValueOnce({ path: 'B', entries: [] });
	const result = chooseFileDestination(entry('Report', 'file'), load, () => false);
	await Promise.resolve();
	press('A');
	button('[data-destination-up]').click();
	await Promise.resolve();
	press('B');
	await Promise.resolve();
	expect(submit().disabled).toBe(true);
	finish({ path: 'A', entries: [entry('A/Old')] });
	await Promise.resolve();
	expect(document.querySelector('[data-destination-path="A/Old"]')).toBeNull();
	button('[data-destination-retry]').click();
	await Promise.resolve();
	expect(submit().disabled).toBe(true);
	expect(document.querySelector('.destination-status')?.textContent).toContain('too long');
	button('[data-destination-cancel]').click();
	await expect(result).resolves.toBeNull();
});

it('moves with the original version, refreshes both directories and does not fetch the current path twice', async () => {
	history.replaceState({}, '', '/files');
	document.body.innerHTML = '<div class="nav-button active" data-route="/files"></div><div id="page-content"></div>';
	const list = vi
		.spyOn(api, 'listFiles')
		.mockResolvedValueOnce({ path: '', entries: [entry('Documents'), entry('Report', 'file')] })
		.mockResolvedValueOnce({ path: 'Documents', entries: [] });
	const move = vi.spyOn(api, 'move').mockResolvedValue({});
	const clear = vi.spyOn(api, 'clearFilePreview').mockResolvedValue(undefined);
	await renderFiles(true);
	button('[data-open="Report"] + .file-card-actions [data-menu-toggle]').click();
	button('[data-file-move="Report"]').click();
	await vi.waitFor(() => expect(button('[data-destination-path="Documents"]')).toBeTruthy());
	press('Documents');
	await vi.waitFor(() => expect(submit().disabled).toBe(false));
	submit().click();
	await vi.waitFor(() => expect(button('[data-open="Report"]')).toBeNull());
	expect(move).toHaveBeenCalledExactlyOnceWith('Report', 'Documents/Report', 'version', false);
	expect(list).toHaveBeenCalledTimes(2);
	expect(clear).toHaveBeenCalledWith('Documents/Report');
	expect(cachedFiles('Documents')).toBeNull();
	expect(cachedFiles('')?.entries.map((item) => item.name)).toEqual(['Documents']);
});
