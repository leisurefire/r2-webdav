import type {
	BookmarkHub,
	CalendarEvent,
	CalendarSummary,
	FileEntry,
	FileListing,
	Note,
	NoteFolder,
	NotePage,
} from '@r2-webdav/shared-types';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';

export const TEST_ACCOUNT_USERNAME = 'test';
export const TEST_ACCOUNT_PASSWORD = 'test';
export const BACKEND_SESSION_TOKEN_KEY = 'r2_session_token';
export const TEST_SESSION_KEY = 'r2_local_test_session';
export const TEST_DATA_KEY = 'r2_local_test_data_v1';

interface LocalFile {
	path: string;
	type: 'file' | 'directory';
	content: string;
	contentType: string;
	modifiedAt: string;
}

interface LocalData {
	files: LocalFile[];
	events: CalendarEvent[];
	notes: Note[];
	folders: NoteFolder[];
}

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
const cleanPath = (path: string) => path.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
const parentPath = (path: string) => path.split('/').slice(0, -1).join('/');

function seedData(): LocalData {
	const timestamp = now();
	const noteId = id();
	return {
		files: [
			{
				path: 'Welcome.txt',
				type: 'file',
				content: 'This test workspace is stored only in this browser.',
				contentType: 'text/plain; charset=utf-8',
				modifiedAt: timestamp,
			},
		],
		events: [],
		notes: [
			{
				id: noteId,
				title: 'Local test workspace',
				content: 'This account never connects to the backend or AI services. Changes stay in localStorage.',
				pinned: true,
				archived: false,
				createdAt: timestamp,
				updatedAt: timestamp,
				accessedAt: timestamp,
				folderId: null,
			},
		],
		folders: [],
	};
}

function load(): LocalData {
	try {
		const value = tryGetLocalStorage(TEST_DATA_KEY);
		if (value) return JSON.parse(value) as LocalData;
	} catch {
		// Reset malformed test data to the bundled local seed.
	}
	const data = seedData();
	save(data);
	return data;
}

function save(data: LocalData): void {
	trySetLocalStorage(TEST_DATA_KEY, JSON.stringify(data));
}

function etag(value: LocalFile): string {
	let hash = 2166136261;
	for (const character of `${value.path}\0${value.content}\0${value.modifiedAt}`) {
		hash ^= character.charCodeAt(0);
		hash = Math.imul(hash, 16777619);
	}
	return `"local-${(hash >>> 0).toString(16)}"`;
}

function fileEntry(file: LocalFile): FileEntry {
	return {
		name: file.path.split('/').at(-1) ?? file.path,
		path: file.path,
		type: file.type,
		size: file.type === 'file' ? new Blob([file.content]).size : 0,
		contentType: file.type === 'file' ? file.contentType : undefined,
		modifiedAt: file.modifiedAt,
		etag: etag(file),
	};
}

export function isTestSession(): boolean {
	const active = tryGetLocalStorage(TEST_SESSION_KEY) === '1';
	// A local test session must never coexist with a bearer credential. This
	// also removes a token restored by stale browser state or another tab.
	if (active) tryRemoveLocalStorage(BACKEND_SESSION_TOKEN_KEY);
	return active;
}

export function loginTestAccount(username: string, password: string): boolean {
	if (username !== TEST_ACCOUNT_USERNAME || password !== TEST_ACCOUNT_PASSWORD) return false;
	tryRemoveLocalStorage(BACKEND_SESSION_TOKEN_KEY);
	if (!trySetLocalStorage(TEST_SESSION_KEY, '1')) return false;
	load();
	return true;
}

export function isTestAccountUsername(username: string): boolean {
	return username === TEST_ACCOUNT_USERNAME;
}

export function logoutTestAccount(): void {
	tryRemoveLocalStorage(TEST_SESSION_KEY);
}

export const localTestApi = {
	listFiles(path: string): FileListing {
		const data = load();
		const directory = cleanPath(path);
		const entries = data.files
			.filter((file) => parentPath(file.path) === directory)
			.map(fileEntry)
			.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
		return { path: directory, entries };
	},
	fileInfo(path: string) {
		const file = load().files.find((item) => item.path === cleanPath(path) && item.type === 'file');
		if (!file) throw new Error('File not found');
		return { downloadUrl: '', contentType: file.contentType, size: new Blob([file.content]).size, etag: etag(file) };
	},
	previewFile(path: string): Blob {
		const file = load().files.find((item) => item.path === cleanPath(path) && item.type === 'file');
		if (!file) throw new Error('File not found');
		return new Blob([file.content], { type: file.contentType });
	},
	saveTextFile(path: string, content: string, contentType: string): void {
		const data = load();
		const normalized = cleanPath(path);
		const existing = data.files.find((item) => item.path === normalized);
		const file = { path: normalized, type: 'file' as const, content, contentType, modifiedAt: now() };
		if (existing) Object.assign(existing, file);
		else data.files.push(file);
		save(data);
	},
	upload(path: string, file: File): Promise<void> {
		return file.text().then((content) => this.saveTextFile(path, content, file.type || 'application/octet-stream'));
	},
	download(path: string): void {
		const normalized = cleanPath(path);
		const blob = this.previewFile(normalized);
		const anchor = document.createElement('a');
		const url = URL.createObjectURL(blob);
		anchor.href = url;
		anchor.download = normalized.split('/').at(-1) ?? 'download';
		anchor.click();
		URL.revokeObjectURL(url);
	},
	mkdir(path: string): void {
		const data = load();
		const normalized = cleanPath(path);
		if (!data.files.some((item) => item.path === normalized))
			data.files.push({ path: normalized, type: 'directory', content: '', contentType: '', modifiedAt: now() });
		save(data);
	},
	move(from: string, to: string): void {
		const data = load();
		const source = cleanPath(from);
		const destination = cleanPath(to);
		for (const file of data.files) {
			if (file.path === source || file.path.startsWith(`${source}/`))
				file.path = `${destination}${file.path.slice(source.length)}`;
		}
		save(data);
	},
	deleteFile(path: string): void {
		const data = load();
		const normalized = cleanPath(path);
		data.files = data.files.filter((file) => file.path !== normalized && !file.path.startsWith(`${normalized}/`));
		save(data);
	},
	calendars(): CalendarSummary[] {
		return [{ id: 'default', displayName: 'Local calendar', color: '#0f6fec', ctag: String(load().events.length + 1) }];
	},
	events(calendarId: string, from: string, to: string): CalendarEvent[] {
		const start = Date.parse(from);
		const end = Date.parse(to);
		return load().events.filter(
			(event) => event.calendarId === calendarId && Date.parse(event.end) > start && Date.parse(event.start) < end,
		);
	},
	putEvent(calendarId: string, changes: Partial<CalendarEvent>): CalendarEvent {
		const data = load();
		const uid = changes.uid ?? id();
		const existing = data.events.find((event) => event.uid === uid && event.calendarId === calendarId);
		const event: CalendarEvent = {
			uid,
			title: changes.title?.trim() || '(Untitled)',
			start: changes.start ?? now(),
			end: changes.end ?? changes.start ?? now(),
			allDay: changes.allDay ?? false,
			calendarId,
			...changes,
		};
		if (existing) Object.assign(existing, event);
		else data.events.push(event);
		save(data);
		return event;
	},
	deleteEvent(calendarId: string, uid: string): void {
		const data = load();
		data.events = data.events.filter((event) => event.calendarId !== calendarId || event.uid !== uid);
		save(data);
	},
	notes(page = 1, archived = false, folderId?: string | null, limit = 50, includeContent = true): NotePage {
		const matching = load()
			.notes.filter(
				(note) => note.archived === archived && (folderId === undefined || (note.folderId ?? null) === folderId),
			)
			.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
		const offset = (page - 1) * limit;
		const items = matching
			.slice(offset, offset + limit)
			.map((note) => ({ ...note, content: includeContent ? note.content : '' }));
		return { items, page, pageSize: limit, total: matching.length, hasMore: offset + limit < matching.length };
	},
	getNote(noteId: string): Note {
		const note = load().notes.find((item) => item.id === noteId);
		if (!note) throw new Error('Note not found');
		return note;
	},
	noteFolders(): NoteFolder[] {
		const data = load();
		return data.folders.map((folder) => ({
			...folder,
			noteCount: data.notes.filter((note) => note.folderId === folder.id && !note.archived).length,
		}));
	},
	createNoteFolder(name: string, parentId: string | null): NoteFolder {
		const data = load();
		const timestamp = now();
		const folder = { id: id(), name: name.trim(), parentId, noteCount: 0, createdAt: timestamp, updatedAt: timestamp };
		data.folders.push(folder);
		save(data);
		return folder;
	},
	updateNoteFolder(folderId: string, changes: { name?: string; parentId?: string | null }): NoteFolder {
		const data = load();
		const folder = data.folders.find((item) => item.id === folderId);
		if (!folder) throw new Error('Folder not found');
		Object.assign(folder, changes, { updatedAt: now() });
		save(data);
		return folder;
	},
	deleteNoteFolder(folderId: string): { deleted: boolean } {
		const data = load();
		data.folders = data.folders.filter((folder) => folder.id !== folderId);
		for (const note of data.notes) if (note.folderId === folderId) note.folderId = null;
		save(data);
		return { deleted: true };
	},
	createNote(title: string, content: string, folderId?: string | null, requestedId?: string): Note {
		const data = load();
		const timestamp = now();
		const note: Note = {
			id: requestedId ?? id(),
			title: title.trim() || 'Untitled note',
			content,
			pinned: false,
			archived: false,
			folderId: folderId ?? null,
			createdAt: timestamp,
			updatedAt: timestamp,
			accessedAt: timestamp,
		};
		data.notes.unshift(note);
		save(data);
		return note;
	},
	updateNote(
		noteId: string,
		changes: Partial<Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId'>>,
	): Note {
		const data = load();
		const note = data.notes.find((item) => item.id === noteId);
		if (!note) throw new Error('Note not found');
		Object.assign(note, changes, { updatedAt: now(), accessedAt: now() });
		save(data);
		return note;
	},
	deleteNote(noteId: string): { deleted: boolean } {
		const data = load();
		data.notes = data.notes.filter((note) => note.id !== noteId);
		save(data);
		return { deleted: true };
	},
	bookmarks(): BookmarkHub | null {
		return null;
	},
};
