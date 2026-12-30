/** @vitest-environment jsdom */
import { expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { cachedFiles, renderFiles } from './files';
import * as helpers from '../ui/helpers';
import * as shell from '../shell';

it('shares directory reads, patches confirmed creates/deletes, and still revalidates on refresh or expiry', async () => {
	history.replaceState({}, '', '/files');
	document.body.innerHTML = '<div class="nav-button active" data-route="/files"></div><div id="page-content"></div>';
	const list = vi.spyOn(api, 'listFiles').mockResolvedValue({ path: '', entries: [] });
	const now = Date.now();
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
	vi.spyOn(helpers, 'openTextDialog').mockResolvedValue('docs');
	vi.spyOn(shell, 'confirmAction').mockResolvedValue(true);
	vi.spyOn(api, 'mkdir').mockResolvedValue({ etag: 'v1', modifiedAt: new Date(now).toUTCString() });
	const remove = vi.spyOn(api, 'deleteFile').mockResolvedValue({});
	try {
		await Promise.all([renderFiles(), renderFiles(), renderFiles()]);
		expect(list).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(now + 20000);
		document.querySelector<HTMLButtonElement>('[data-files-mkdir]')!.click();
		await vi.waitFor(() => expect(document.querySelector('[data-open="docs"]')).toBeTruthy());
		document.querySelector<HTMLButtonElement>('.file-card [data-menu-toggle]')!.click();
		expect(document.querySelector('[data-download]')).toBeNull();
		document.querySelector<HTMLButtonElement>('[data-delete="docs"]')!.click();
		await vi.waitFor(() => expect(document.querySelector('[data-open="docs"]')).toBeNull());
		expect(remove).toHaveBeenCalledWith('docs', 'v1');
		await renderFiles();
		expect(list).toHaveBeenCalledTimes(1);
		clock.mockReturnValue(now + 30001);
		await renderFiles();
		expect(list).toHaveBeenCalledTimes(2);
		await renderFiles(true);
		expect(list).toHaveBeenCalledTimes(3);

		// A manual refresh started before the mutation must not overwrite its result.
		let finishRead!: () => void;
		list.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRead = () => resolve({ path: '', entries: [] });
				}),
		);
		const refreshing = renderFiles(true);
		list.mockResolvedValueOnce({
			path: '',
			entries: [
				{ name: 'docs', path: 'docs', type: 'directory', size: 0, modifiedAt: new Date(now).toISOString(), etag: 'v2' },
			],
		});
		document.querySelector<HTMLButtonElement>('[data-files-mkdir]')!.click();
		await vi.waitFor(() => expect(document.querySelector('[data-open="docs"]')).toBeTruthy());
		expect(list).toHaveBeenCalledTimes(5);
		finishRead();
		await refreshing;
		expect(cachedFiles('')?.entries[0]?.etag).toBe('v2');
		expect(document.querySelector('[data-open="docs"]')).toBeTruthy();
	} finally {
		vi.restoreAllMocks();
		document.body.replaceChildren();
	}
});
