import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';
import { errorMessage } from '../i18n/errors';
import { api, hasSession } from './client';
import {
	BACKEND_SESSION_TOKEN_KEY,
	MAX_LOCAL_TEST_DATA_CHARACTERS,
	normalizeLocalTestData,
	TEST_DATA_KEY,
	TEST_SESSION_KEY,
} from './localTestAccount';

const values = new Map<string, string>();

beforeEach(() => {
	values.clear();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(() => Promise.reject(new Error('network access is forbidden in this test'))),
	);
});

describe('local test account', () => {
	it('does not publish a session if initializing the workspace cannot persist', async () => {
		vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
			if (key === TEST_DATA_KEY) throw new DOMException('Full', 'QuotaExceededError');
			values.set(key, value);
		});
		await expect(api.login('test', 'test')).rejects.toThrow('persist');
		expect(localStorage.getItem(TEST_SESSION_KEY)).toBeNull();
		expect(hasSession()).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('searches all local note text with excerpts and paging, without sending drafts over the network', async () => {
		await api.login('test', 'test');
		const data = JSON.parse(localStorage.getItem(TEST_DATA_KEY)!);
		data.notes = Array.from({ length: 41 }, (_, i) => ({
			...data.notes[0],
			id: crypto.randomUUID(),
			title: 'Sample ' + i,
			content: 'x'.repeat(500) + '计划 pLan %_' + 'x'.repeat(600),
			pinned: i === 0,
			archived: i === 40,
		}));
		localStorage.setItem(TEST_DATA_KEY, JSON.stringify(data));
		const first = await api.searchNotes('计划 Plan %_');
		const next = await api.searchNotes('计划 Plan %_', 2);
		expect(first).toMatchObject({ total: 41, page: 1, hasMore: true });
		expect(first.items[0]).toMatchObject({ title: 'Sample 0', pinned: true });
		expect(first.items[0].excerpt).toContain('计划 pLan %_');
		expect(first.items[0].excerpt.length).toBeLessThanOrEqual(240);
		expect(first.items[0]).not.toHaveProperty('content');
		expect(next.items).toHaveLength(1);
		expect(next.items[0].archived).toBe(true);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('reuses validated data, observes external changes, and rolls back failed persistence', async () => {
		await api.login('test', 'test');
		const parse = vi.spyOn(JSON, 'parse');
		await api.listFiles('');
		await api.listFiles('');
		expect(parse).not.toHaveBeenCalled();
		parse.mockRestore();
		const data = JSON.parse(localStorage.getItem(TEST_DATA_KEY)!);
		data.files.find((file: { path: string }) => file.path === 'Welcome.txt').content = 'Changed in another tab';
		localStorage.setItem(TEST_DATA_KEY, JSON.stringify(data));
		expect(await (await api.previewFile('Welcome.txt')).text()).toBe('Changed in another tab');
		const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
			throw new Error('Storage full');
		});
		await expect(api.saveTextFile('uncommitted.txt', 'unsaved', 'text/plain')).rejects.toThrow();
		write.mockRestore();
		expect((await api.listFiles('')).entries.some((file) => file.name === 'uncommitted.txt')).toBe(false);
	});

	it('logs in and serves mutable workspace data without contacting the backend', async () => {
		await api.login('test', 'test');
		expect(hasSession()).toBe(true);
		expect(localStorage.getItem(BACKEND_SESSION_TOKEN_KEY)).toBeNull();
		expect(fetch).not.toHaveBeenCalled();

		const initial = await api.listFiles('');
		expect(initial.entries.map((entry) => entry.name)).toContain('Welcome.txt');
		const firstEtag = await api.saveTextFile('local.txt', 'browser only', 'text/plain');
		const secondEtag = await api.saveTextFile('local.txt', 'second version', 'text/plain', firstEtag);
		expect(secondEtag).not.toBe(firstEtag);
		await expect(api.saveTextFile('local.txt', 'stale overwrite', 'text/plain', firstEtag)).rejects.toMatchObject({
			status: 412,
		});
		expect(await api.previewFile('local.txt')).toEqual(new Blob(['second version'], { type: 'text/plain' }));
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).toContain('local.txt');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('reads a root BookmarkHub backup through file upload, edit, rename and delete', async () => {
		await api.login('test', 'test');
		const filename = 'bookmarkhub.json';
		const hub = {
			version: '1',
			uniqueId: 'backup',
			nodes: [{ id: '1', title: 'Example', url: 'https://example.com/', dateModified: 0 }],
		};
		expect(await api.bookmarks()).toBeNull();
		await expect(api.fileInfo(filename)).rejects.toMatchObject({ status: 404 });
		await api.upload(filename, new File([JSON.stringify(hub)], filename), () => {});
		expect(await api.bookmarks()).toEqual(hub);
		await api.move(filename, 'old.json', (await api.fileInfo(filename)).etag);
		expect(await api.bookmarks()).toBeNull();
		const etag = await api.saveTextFile(filename, '{}', 'application/json');
		await expect(api.bookmarks()).rejects.toThrow();
		await api.deleteFile(filename, etag);
		expect(await api.bookmarks()).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('moves nested content and keeps a populated folder intact on a name conflict', async () => {
		await api.login('test', 'test');
		await api.mkdir('Projects');
		await api.mkdir('Projects/Folder');
		await api.saveTextFile('Projects/Folder/readme.txt', 'kept', 'text/plain');
		await api.mkdir('Archive');
		await api.move('Projects', 'Archive/Projects');
		const path = 'Archive/Projects/Folder/readme.txt';
		await expect(api.move('Welcome.txt', 'Archive/Projects', undefined, true)).rejects.toThrow();
		expect(await (await api.previewFile(path)).text()).toBe('kept');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('resolves internal-link candidates by exact title without loading note bodies', async () => {
		await api.login('test', 'test');
		await api.createNote('Project Plan', 'private body');
		await api.createNote('Project Planning', 'other body');

		const page = await api.notesByTitle('project plan');

		expect(page.items).toHaveLength(1);
		expect(page.items[0]).toMatchObject({ title: 'Project Plan', content: '' });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('removes a stale bearer token and cannot reuse it while the test session is active', async () => {
		await api.login('test', 'test');
		localStorage.setItem(
			BACKEND_SESSION_TOKEN_KEY,
			'00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
		);

		expect(hasSession()).toBe(true);
		expect(localStorage.getItem(BACKEND_SESSION_TOKEN_KEY)).toBeNull();
		await api.listFiles('');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('rejects AI and invalid test credentials locally without any network request', async () => {
		await expect(api.login('test', 'wrong')).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
		expect(fetch).not.toHaveBeenCalled();

		await api.login('test', 'test');
		await expect(api.ai({ model: 'anything', action: 'generate', text: 'hello' }, () => {})).rejects.toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
		});
		await expect(api.aiModels()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('clears the local session without calling logout on the server', async () => {
		await api.login('test', 'test');
		expect(localStorage.getItem(TEST_DATA_KEY)).not.toBeNull();
		await api.logout();
		expect(hasSession()).toBe(false);
		expect(localStorage.getItem(TEST_DATA_KEY)).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('replaces malformed or oversized persisted data with a validated seed', async () => {
		await api.login('test', 'test');
		localStorage.setItem(TEST_DATA_KEY, JSON.stringify({ files: {}, events: [], notes: [], folders: [] }));
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).toContain('Welcome.txt');

		localStorage.setItem(TEST_DATA_KEY, 'x'.repeat(MAX_LOCAL_TEST_DATA_CHARACTERS + 1));
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).toContain('Welcome.txt');
		expect(localStorage.getItem(TEST_DATA_KEY)!.length).toBeLessThan(MAX_LOCAL_TEST_DATA_CHARACTERS);
	});

	it('rejects traversal paths and oversized local file content before persisting it', async () => {
		await api.login('test', 'test');
		await expect(api.saveTextFile('../outside.txt', 'no', 'text/plain')).rejects.toThrow(
			'Invalid local workspace path',
		);
		await expect(api.saveTextFile('large.txt', 'x'.repeat(2 * 1024 * 1024 + 1), 'text/plain')).rejects.toThrow(
			'up to 2 MiB',
		);
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).not.toContain('large.txt');
		await expect(api.listFiles('/aliased')).rejects.toThrow('Invalid local workspace path');
		await expect(api.listFiles('double//separator')).rejects.toThrow('Invalid local workspace path');
		await expect(api.listFiles(`control-${String.fromCharCode(0x80)}`)).rejects.toThrow('Invalid local workspace path');
		await expect(api.listFiles('界'.repeat(86))).rejects.toThrow('Invalid local workspace path');
		await expect(api.listFiles(Array(5).fill('a'.repeat(250)).join('/'))).rejects.toThrow(
			'Invalid local workspace path',
		);
		await expect(
			api.upload(
				'binary.bin',
				new File([new Uint8Array([0xff, 0x00, 0xfe])], 'binary.bin', { type: 'application/octet-stream' }),
				() => {},
			),
		).rejects.toThrow('UTF-8 text');
		await expect(
			api.upload(
				'spoofed.txt',
				new File([new Uint8Array([0xc3, 0x28])], 'spoofed.txt', { type: 'text/plain' }),
				() => {},
			),
		).rejects.toThrow('UTF-8 text');
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).not.toContain('binary.bin');
	});

	it('keeps file conflicts typed and shows local recovery instructions in the selected language', async () => {
		setLocale('zh');
		try {
			await api.login('test', 'test');
			const original = await api.fileInfo('Welcome.txt');
			await api.saveTextFile('Welcome.txt', 'Changed', 'text/plain', original.etag);
			const failed = await api.move('Welcome.txt', 'other.txt', original.etag).catch((error: unknown) => error);
			expect(failed).toMatchObject({ status: 412, code: 'CONFLICT' });
			expect(errorMessage(failed)).toContain('内容已更改');
			expect(await api.previewFile('Welcome.txt').then((blob) => blob.text())).toBe('Changed');
			await expect(
				api.upload('photo.png', new File([''], 'photo.png', { type: 'image/png' }), () => {}),
			).rejects.toThrow('请在测试账户上传 UTF-8');
			setLocale('en');
			expect(errorMessage(failed)).toContain('This item changed');
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			setLocale('en');
		}
	});

	it('rejects orphan and cyclic folder relationships in persisted state', () => {
		const timestamp = new Date().toISOString();
		const a = '00000000-0000-4000-8000-000000000001';
		const b = '00000000-0000-4000-8000-000000000002';
		const folder = (id: string, parentId: string | null) => ({
			id,
			name: id,
			parentId,
			noteCount: 0,
			createdAt: timestamp,
			updatedAt: timestamp,
		});
		expect(
			normalizeLocalTestData({ files: [], events: [], notes: [], folders: [folder(a, b), folder(b, a)] }),
		).toBeNull();
		expect(normalizeLocalTestData({ files: [], events: [], notes: [], folders: [folder(a, b)] })).toBeNull();
		expect(
			normalizeLocalTestData({
				files: [
					{ path: 'missing/child.txt', type: 'file', content: '', contentType: 'text/plain', modifiedAt: timestamp },
				],
				events: [],
				notes: [],
				folders: [],
			}),
		).toBeNull();
		expect(
			normalizeLocalTestData({
				files: [
					{ path: 'parent', type: 'file', content: '', contentType: 'text/plain', modifiedAt: timestamp },
					{ path: 'parent/child', type: 'directory', content: '', contentType: '', modifiedAt: timestamp },
				],
				events: [],
				notes: [],
				folders: [],
			}),
		).toBeNull();
	});

	it('keeps local file mutations inside a reachable directory tree', async () => {
		await api.login('test', 'test');
		await expect(api.saveTextFile('missing/child.txt', 'x', 'text/plain')).rejects.toThrow(
			'Parent directory not found',
		);
		await expect(api.mkdir('Welcome.txt/child')).rejects.toThrow('Parent directory not found');
		await api.mkdir('folder');
		await api.mkdir('folder/child');
		await expect(api.move('folder', 'folder/child/nested')).rejects.toThrow('outside the current folder');
		await expect(api.move('folder', 'folder')).rejects.toThrow('outside the current folder');
	});

	it('preserves a valid lunar event and rejects a zero-duration event', async () => {
		await api.login('test', 'test');
		const start = '2026-08-29T08:00:00.000Z';
		const saved = await api.putEvent('default', {
			title: 'Lunar birthday',
			start,
			end: '2026-08-29T09:00:00.000Z',
			allDay: false,
			calendarSystem: 'lunar',
			lunarDate: { year: 2026, month: 7, day: 17, leap: false },
		});
		expect(saved.lunarDate).toEqual({ year: 2026, month: 7, day: 17, leap: false });
		await expect(api.putEvent('default', { title: 'Invalid', start, end: start, allDay: false })).rejects.toThrow(
			'Invalid local calendar event',
		);
		await expect(
			api.putEvent('default', {
				title: 'x'.repeat(201),
				start,
				end: '2026-08-29T09:00:00.000Z',
				allDay: false,
			}),
		).rejects.toThrow('Invalid local calendar event');
		await expect(
			api.putEvent('default', {
				uid: 'x'.repeat(201),
				title: 'Invalid UID',
				start,
				end: '2026-08-29T09:00:00.000Z',
				allDay: false,
			}),
		).rejects.toThrow('Invalid local calendar event');
		await expect(
			api.putEvent('default', {
				title: 'Invalid location',
				location: 'x'.repeat(501),
				start,
				end: '2026-08-29T09:00:00.000Z',
				allDay: false,
			}),
		).rejects.toThrow('Invalid local calendar event');
		await expect(
			api.putEvent('not/a/calendar', {
				title: 'Invalid calendar',
				start,
				end: '2026-08-29T09:00:00.000Z',
				allDay: false,
			}),
		).rejects.toThrow('Invalid calendar identifier');
	});

	it('changes local calendar revisions on edits and enforces note versions', async () => {
		await api.login('test', 'test');
		const start = '2026-08-29T08:00:00.000Z';
		const beforeCtag = (await api.calendars())[0]!.ctag;
		const created = await api.putEvent('default', {
			uid: '逻辑日程',
			resourceName: 'client-item.ics',
			title: 'First title',
			start,
			end: '2026-08-29T09:00:00.000Z',
			allDay: false,
		});
		const createdCtag = (await api.calendars())[0]!.ctag;
		const changed = await api.putEvent('default', { ...created, title: 'Changed title' });
		expect(createdCtag).not.toBe(beforeCtag);
		expect((await api.calendars())[0]!.ctag).not.toBe(createdCtag);
		await expect(api.deleteEvent('default', created.uid, '"stale"', 'client-item.ics')).rejects.toMatchObject({
			status: 412,
		});
		await expect(api.deleteEvent('default', changed.uid, changed.etag, 'client-item.ics')).resolves.toBeUndefined();
		await expect(api.putEvent('default', { ...changed, title: 'Stale resurrection' })).rejects.toMatchObject({
			status: 412,
		});

		const note = (await api.notes()).items[0]!;
		const accessedAt = note.accessedAt;
		const updated = await api.updateNote(note.id, { pinned: !note.pinned }, note.updatedAt);
		expect(updated.updatedAt > note.updatedAt).toBe(true);
		expect(updated.accessedAt).toBe(accessedAt);
		await expect(api.updateNote(note.id, { archived: true }, note.updatedAt)).rejects.toMatchObject({ status: 409 });
		await expect(api.deleteNote(note.id, note.updatedAt)).rejects.toMatchObject({ status: 409 });
		await expect(api.deleteNote(note.id, updated.updatedAt)).resolves.toEqual({ deleted: true });

		const folder = await api.createNoteFolder('Versioned folder');
		const renamed = await api.updateNoteFolder(folder.id, { name: 'Renamed folder' }, folder.updatedAt);
		expect(renamed.updatedAt > folder.updatedAt).toBe(true);
		await expect(api.deleteNoteFolder(folder.id, folder.updatedAt)).rejects.toMatchObject({ status: 409 });
		await expect(api.deleteNoteFolder(folder.id, renamed.updatedAt)).resolves.toEqual({ deleted: true });
	});

	it('preserves duplicate logical UIDs in distinct resources and rejects resource/UID mismatches', async () => {
		await api.login('test', 'test');
		const start = '2026-08-29T08:00:00.000Z';
		const first = await api.putEvent('default', {
			uid: 'shared UID',
			resourceName: 'first.ics',
			title: 'First',
			start,
			end: '2026-08-29T09:00:00.000Z',
			allDay: false,
		});
		await api.putEvent('default', {
			uid: 'shared UID',
			resourceName: 'second.ics',
			title: 'Second',
			start,
			end: '2026-08-29T10:00:00.000Z',
			allDay: false,
		});
		expect(
			(await api.events('default', '2026-08-29', '2026-08-30')).filter((event) => event.uid === 'shared UID'),
		).toHaveLength(2);
		await expect(
			api.putEvent('default', { ...first, uid: 'different UID', resourceName: 'first.ics' }),
		).rejects.toMatchObject({ status: 409 });
		await expect(api.deleteEvent('default', 'different UID', first.etag, 'first.ics')).rejects.toMatchObject({
			status: 409,
		});
	});

	it('returns not-found failures and advances reparented folder and note versions', async () => {
		await api.login('test', 'test');
		await expect(api.deleteFile('missing.txt')).rejects.toMatchObject({ status: 404 });
		await expect(api.deleteEvent('default', 'missing')).rejects.toMatchObject({ status: 404 });
		await expect(
			api.deleteNote('00000000-0000-4000-8000-000000000099', '2026-08-29T00:00:00.000Z'),
		).rejects.toMatchObject({ status: 404 });

		const parent = await api.createNoteFolder('Parent');
		const child = await api.createNoteFolder('Child', parent.id);
		const note = await api.createNote('Nested note', '', parent.id);
		await api.deleteNoteFolder(parent.id, parent.updatedAt);
		const movedChild = (await api.noteFolders()).find((folder) => folder.id === child.id)!;
		const movedNote = await api.getNote(note.id);
		expect(movedChild.parentId).toBeNull();
		expect(movedChild.updatedAt > child.updatedAt).toBe(true);
		expect(movedNote.folderId).toBeNull();
		expect(movedNote.updatedAt > note.updatedAt).toBe(true);
	});
});
