/** @vitest-environment jsdom */

import type { NoteFolder } from '@r2-webdav/shared-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { moveNoteFolderOptimistically, queueNoteFolderMutation, waitForNoteFolderMutation } from './scope';
import { noteFolderMutationVersions, setNoteFolders, setNotesData } from './store';

afterEach(() => {
	vi.restoreAllMocks();
	setNoteFolders([]);
	setNotesData(null);
	noteFolderMutationVersions.clear();
});

describe('note folder mutation serialization', () => {
	it('serializes consecutive moves using committed server versions', async () => {
		const folder: NoteFolder = {
			id: '00000000-0000-4000-8000-000000000001',
			name: 'Folder',
			parentId: null,
			noteCount: 0,
			createdAt: '2026-08-29T00:00:00.000Z',
			updatedAt: '2026-08-29T00:00:00.000Z',
		};
		const parentA: NoteFolder = { ...folder, id: '00000000-0000-4000-8000-000000000002', name: 'A' };
		const parentB: NoteFolder = { ...folder, id: '00000000-0000-4000-8000-000000000003', name: 'B' };
		setNoteFolders([folder, parentA, parentB]);
		let resolveFirst!: (folder: NoteFolder) => void;
		const first = new Promise<NoteFolder>((resolve) => (resolveFirst = resolve));
		const update = vi
			.spyOn(api, 'updateNoteFolder')
			.mockReturnValueOnce(first)
			.mockResolvedValueOnce({ ...folder, parentId: parentB.id, updatedAt: '2026-08-29T00:00:02.000Z' })
			.mockResolvedValueOnce({
				...folder,
				name: 'Renamed',
				parentId: parentB.id,
				updatedAt: '2026-08-29T00:00:03.000Z',
			});

		moveNoteFolderOptimistically(folder.id, parentA.id);
		moveNoteFolderOptimistically(folder.id, parentB.id);
		expect(folder).toMatchObject({ parentId: parentB.id, updatedAt: '2026-08-29T00:00:00.000Z' });
		await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
		expect(update).toHaveBeenNthCalledWith(1, folder.id, { parentId: parentA.id }, folder.createdAt);

		resolveFirst({ ...folder, parentId: parentA.id, updatedAt: '2026-08-29T00:00:01.000Z' });
		await waitForNoteFolderMutation(folder.id);
		expect(update).toHaveBeenNthCalledWith(2, folder.id, { parentId: parentB.id }, '2026-08-29T00:00:01.000Z');
		expect(folder).toMatchObject({ parentId: parentB.id, updatedAt: '2026-08-29T00:00:02.000Z' });

		const renamed = await queueNoteFolderMutation(folder.id, () =>
			api.updateNoteFolder(folder.id, { name: 'Renamed' }, folder.updatedAt),
		);
		Object.assign(folder, renamed);
		expect(update).toHaveBeenNthCalledWith(3, folder.id, { name: 'Renamed' }, '2026-08-29T00:00:02.000Z');
		expect(folder).toMatchObject({ name: 'Renamed', updatedAt: '2026-08-29T00:00:03.000Z' });
	});
});
