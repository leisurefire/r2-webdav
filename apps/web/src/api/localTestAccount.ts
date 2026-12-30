import { BOOKMARK_FILE, parseBackup } from '../bookmarks/backup';
import { searchNotePage } from '../notes/search';
import { ApiError } from './error';
import { testAccountText } from '../i18n/testAccount';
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
import { isRecord, isUuid } from '@r2-webdav/shared-types';
import { normalizeCalendarEvent, validCalendarId } from '../calendarValidation';
import {
	MAX_NOTE_BODY_CHARACTERS,
	normalizeNote,
	normalizeNoteFolders,
	noteMutationRequestFits,
	validNoteLabel,
} from '../notes/validation';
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

export const MAX_LOCAL_TEST_DATA_CHARACTERS = 4 * 1024 * 1024;
export const MAX_LOCAL_TEST_FILES = 1_000;
export const MAX_LOCAL_TEST_EVENTS = 2_000;
export const MAX_LOCAL_TEST_NOTES = 2_000;
export const MAX_LOCAL_TEST_FOLDERS = 500;
export const MAX_LOCAL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_FILE_KEY_BYTES = 1024;
const textEncoder = new TextEncoder();

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();
function cleanPath(path: string, allowRoot = true): string {
	const normalized = path.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
	const parts = normalized ? normalized.split('/') : [];
	if (
		path !== normalized ||
		(!allowRoot && !normalized) ||
		normalized.length > 4_096 ||
		parts.some(
			(part) =>
				!part ||
				part === '.' ||
				part === '..' ||
				part.length > 255 ||
				textEncoder.encode(part).byteLength > 255 ||
				/[\u0000-\u001f\u007f-\u009f\\]/.test(part),
		) ||
		textEncoder.encode(normalized ? `files/${normalized}` : 'files').byteLength > MAX_LOCAL_FILE_KEY_BYTES
	)
		throw new ApiError('Invalid local workspace path', 400, 'BAD_REQUEST');
	return normalized;
}
const parentPath = (path: string) => path.split('/').slice(0, -1).join('/');

function validDate(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function normalizeLocalFile(value: unknown): LocalFile | null {
	if (
		!isRecord(value) ||
		typeof value.path !== 'string' ||
		(value.type !== 'file' && value.type !== 'directory') ||
		typeof value.content !== 'string' ||
		textEncoder.encode(value.content).byteLength > MAX_LOCAL_FILE_BYTES ||
		typeof value.contentType !== 'string' ||
		value.contentType.length > 1_024 ||
		!validDate(value.modifiedAt)
	)
		return null;
	let path: string;
	try {
		path = cleanPath(value.path, false);
	} catch {
		return null;
	}
	return {
		path,
		type: value.type,
		content: value.type === 'directory' ? '' : value.content,
		contentType: value.type === 'directory' ? '' : value.contentType,
		modifiedAt: value.modifiedAt,
	};
}

const normalizeLocalEvent = normalizeCalendarEvent;

export function normalizeLocalTestData(value: unknown): LocalData | null {
	if (
		!isRecord(value) ||
		!Array.isArray(value.files) ||
		value.files.length > MAX_LOCAL_TEST_FILES ||
		!Array.isArray(value.events) ||
		value.events.length > MAX_LOCAL_TEST_EVENTS ||
		!Array.isArray(value.notes) ||
		value.notes.length > MAX_LOCAL_TEST_NOTES ||
		!Array.isArray(value.folders) ||
		value.folders.length > MAX_LOCAL_TEST_FOLDERS
	)
		return null;
	const files = value.files.map(normalizeLocalFile);
	const events = value.events.map((event) => normalizeLocalEvent(event));
	const notes = value.notes.map(normalizeNote);
	const folders = normalizeNoteFolders(value.folders, MAX_LOCAL_TEST_FOLDERS);
	if (files.some((item) => !item) || events.some((item) => !item) || notes.some((item) => !item) || folders === null)
		return null;
	if (new Set(files.map((file) => file!.path)).size !== files.length) return null;
	if (
		new Set(
			events.map((event) => `${event!.calendarId}\0${event!.resourceName ?? `uid:${event!.uid}`}\0${event!.start}`),
		).size !== events.length
	)
		return null;
	if (new Set(notes.map((note) => note!.id)).size !== notes.length) return null;
	if (new Set(folders.map((folder) => folder.id)).size !== folders.length) return null;
	const fileByPath = new Map((files as LocalFile[]).map((file) => [file.path, file]));
	for (const file of files as LocalFile[]) {
		const parent = parentPath(file.path);
		if (parent && fileByPath.get(parent)?.type !== 'directory') return null;
	}
	const folderById = new Map(folders.map((folder) => [folder.id, folder]));
	const siblingNames = new Set<string>();
	for (const folder of folders) {
		if (folder.parentId !== null && !folderById.has(folder.parentId)) return null;
		const siblingKey = `${folder.parentId ?? ''}\0${folder.name.toLocaleLowerCase()}`;
		if (siblingNames.has(siblingKey)) return null;
		siblingNames.add(siblingKey);
	}
	const folderStates = new Map<string, 1 | 2>();
	const visitFolder = (folder: NoteFolder): boolean => {
		const state = folderStates.get(folder.id);
		if (state === 1) return false;
		if (state === 2) return true;
		folderStates.set(folder.id, 1);
		if (folder.parentId && !visitFolder(folderById.get(folder.parentId)!)) return false;
		folderStates.set(folder.id, 2);
		return true;
	};
	if (!folders.every(visitFolder)) return null;
	if ((notes as Note[]).some(({ folderId }) => folderId != null && !folderById.has(folderId))) return null;
	return {
		files: files as LocalFile[],
		events: events as CalendarEvent[],
		notes: notes as Note[],
		folders,
	};
}

function seedData(): LocalData {
	const timestamp = now();
	const noteId = id();
	return {
		files: [
			{
				path: 'Welcome.txt',
				type: 'file',
				content: testAccountText('localOnly'),
				contentType: 'text/plain; charset=utf-8',
				modifiedAt: timestamp,
			},
		],
		events: [],
		notes: [
			{
				id: noteId,
				title: testAccountText('title'),
				content: testAccountText('intro'),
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

let cachedWorkspace: { serialized: string; data: LocalData } | null = null;

function load(): LocalData {
	try {
		const value = tryGetLocalStorage(TEST_DATA_KEY);
		// Compare the stored snapshot on every read so changes in another tab stay visible.
		// Clone the validated snapshot: failed mutations must never change the cache.
		if (value && value === cachedWorkspace?.serialized) return structuredClone(cachedWorkspace.data);
		cachedWorkspace = null;
		if (value && value.length <= MAX_LOCAL_TEST_DATA_CHARACTERS) {
			const normalized = normalizeLocalTestData(JSON.parse(value));
			if (normalized) {
				cachedWorkspace = { serialized: value, data: structuredClone(normalized) };
				return normalized;
			}
		}
	} catch {
		// Reset malformed test data to the bundled local seed.
	}
	tryRemoveLocalStorage(TEST_DATA_KEY);
	const data = seedData();
	save(data);
	return data;
}

function save(data: LocalData): void {
	const normalized = normalizeLocalTestData(data);
	if (!normalized)
		throw new ApiError('Local test workspace data is invalid or exceeds its item limits', 400, 'BAD_REQUEST');
	const serialized = JSON.stringify(normalized);
	if (serialized.length > MAX_LOCAL_TEST_DATA_CHARACTERS) throw new Error(testAccountText('storageLimit'));
	if (!trySetLocalStorage(TEST_DATA_KEY, serialized))
		throw new ApiError('Unable to persist the local test workspace', 507, 'INSUFFICIENT_STORAGE');
	cachedWorkspace = { serialized, data: structuredClone(normalized) };
}

function etag(value: LocalFile): string {
	return `"local-${stableHash(`${value.path}\0${value.content}\0${value.modifiedAt}`)}"`;
}

function stableHash(value: string): string {
	let hash = 2166136261;
	for (const character of value) {
		hash ^= character.charCodeAt(0);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16);
}

function timestampAfter(value: string): string {
	return new Date(Math.max(Date.now(), Date.parse(value) + 1)).toISOString();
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

function requireParentDirectory(data: LocalData, path: string): void {
	const parent = parentPath(path);
	if (parent && data.files.find((file) => file.path === parent)?.type !== 'directory')
		throw new ApiError('Parent directory not found', 404, 'NOT_FOUND');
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
	// Publish the session only after workspace initialization succeeds.
	load();
	if (!trySetLocalStorage(TEST_SESSION_KEY, '1')) return false;
	tryRemoveLocalStorage(BACKEND_SESSION_TOKEN_KEY);
	return true;
}

export function isTestAccountUsername(username: string): boolean {
	return username === TEST_ACCOUNT_USERNAME;
}

export function logoutTestAccount(): void {
	tryRemoveLocalStorage(TEST_SESSION_KEY);
	cachedWorkspace = null;
}

export const localTestApi = {
	listFiles(path: string): FileListing {
		const data = load();
		const directory = cleanPath(path, true);
		const entries = data.files
			.filter((file) => parentPath(file.path) === directory)
			.map(fileEntry)
			.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
		return { path: directory, entries };
	},
	fileInfo(path: string) {
		const file = load().files.find((item) => item.path === cleanPath(path, false) && item.type === 'file');
		if (!file) throw new ApiError('File not found', 404, 'NOT_FOUND');
		return { downloadUrl: '', contentType: file.contentType, size: new Blob([file.content]).size, etag: etag(file) };
	},
	previewFile(path: string): Blob {
		const file = load().files.find((item) => item.path === cleanPath(path, false) && item.type === 'file');
		if (!file) throw new ApiError('File not found', 404, 'NOT_FOUND');
		return new Blob([file.content], { type: file.contentType });
	},
	saveTextFile(path: string, content: string, contentType: string, expectedEtag?: string): string {
		const data = load();
		const normalized = cleanPath(path, false);
		if (textEncoder.encode(content).byteLength > MAX_LOCAL_FILE_BYTES) throw new Error(testAccountText('fileLimit'));
		if (!contentType || contentType.length > 1_024)
			throw new ApiError('Invalid local test file content type', 400, 'BAD_REQUEST');
		const existing = data.files.find((item) => item.path === normalized);
		if (existing?.type === 'directory') throw new Error(testAccountText('nameConflict'));
		if ((existing && (!expectedEtag || etag(existing) !== expectedEtag)) || (!existing && expectedEtag))
			throw new ApiError('File changed in another session', 412, 'CONFLICT');
		requireParentDirectory(data, normalized);
		if (!existing && data.files.length >= MAX_LOCAL_TEST_FILES) throw new Error(testAccountText('storageLimit'));
		const file = { path: normalized, type: 'file' as const, content, contentType, modifiedAt: now() };
		if (existing) Object.assign(existing, file);
		else data.files.push(file);
		save(data);
		return etag(file);
	},
	async upload(path: string, file: File, expectedEtag?: string): Promise<void> {
		if (file.size > MAX_LOCAL_FILE_BYTES) throw new Error(testAccountText('fileLimit'));
		if (
			!file.type.startsWith('text/') &&
			file.type !== 'application/json' &&
			file.type !== 'application/xml' &&
			!file.name.toLocaleLowerCase().endsWith('.md') &&
			path !== BOOKMARK_FILE
		)
			throw new Error(testAccountText('binaryUpload'));
		let content: string;
		try {
			content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
		} catch {
			throw new Error(testAccountText('binaryUpload'));
		}
		const normalized = cleanPath(path, false);
		const existing = load().files.find((item) => item.path === normalized);
		if ((existing && (!expectedEtag || etag(existing) !== expectedEtag)) || (!existing && expectedEtag))
			throw new ApiError('File changed in another session', 412, 'CONFLICT');
		this.saveTextFile(normalized, content, file.type || 'application/octet-stream', expectedEtag);
	},
	download(path: string): void {
		const normalized = cleanPath(path, false);
		const blob = this.previewFile(normalized);
		const anchor = document.createElement('a');
		const url = URL.createObjectURL(blob);
		anchor.href = url;
		anchor.download = normalized.split('/').at(-1) ?? 'download';
		anchor.hidden = true;
		document.body.append(anchor);
		try {
			anchor.click();
		} catch (error) {
			anchor.remove();
			URL.revokeObjectURL(url);
			throw error;
		}
		setTimeout(() => {
			anchor.remove();
			URL.revokeObjectURL(url);
		}, 1_000);
	},
	mkdir(path: string): void {
		const data = load();
		const normalized = cleanPath(path, false);
		const existing = data.files.find((item) => item.path === normalized);
		if (existing?.type === 'file') throw new Error(testAccountText('nameConflict'));
		requireParentDirectory(data, normalized);
		if (!existing) {
			if (data.files.length >= MAX_LOCAL_TEST_FILES) throw new Error(testAccountText('storageLimit'));
			data.files.push({ path: normalized, type: 'directory', content: '', contentType: '', modifiedAt: now() });
		}
		save(data);
	},
	move(from: string, to: string, expectedEtag?: string, overwrite = false): void {
		const data = load();
		const source = cleanPath(from, false);
		const destination = cleanPath(to, false);
		if (source === destination) throw new Error(testAccountText('chooseDestination'));
		if (destination.startsWith(`${source}/`)) throw new Error(testAccountText('chooseDestination'));
		const moving = data.files.filter((file) => file.path === source || file.path.startsWith(`${source}/`));
		if (!moving.length) throw new ApiError('File not found', 404, 'NOT_FOUND');
		const sourceEntry = moving.find((file) => file.path === source)!;
		if (expectedEtag && etag(sourceEntry) !== expectedEtag)
			throw new ApiError('File changed in another session', 412, 'CONFLICT');
		const movingPaths = new Set(moving.map((file) => file.path));
		const destinations = new Set(moving.map((file) => `${destination}${file.path.slice(source.length)}`));
		const conflicts = data.files.filter((file) => !movingPaths.has(file.path) && destinations.has(file.path));
		if (conflicts.length && !overwrite) throw new Error(testAccountText('nameConflict'));
		if (overwrite && conflicts.length) {
			if (sourceEntry.type === 'directory' || conflicts.some((file) => file.type === 'directory'))
				throw new Error(testAccountText('nameConflict'));
			data.files = data.files.filter((file) => file.path !== destination);
		}
		for (const file of data.files) {
			if (file.path === source || file.path.startsWith(`${source}/`))
				file.path = cleanPath(`${destination}${file.path.slice(source.length)}`, false);
		}
		if (!normalizeLocalTestData(data)) throw new ApiError('Move would create an invalid file tree', 400, 'BAD_REQUEST');
		save(data);
	},
	deleteFile(path: string, expectedEtag?: string): void {
		const data = load();
		const normalized = cleanPath(path, false);
		const existing = data.files.find((file) => file.path === normalized);
		if (!existing) throw new ApiError('File not found', 404, 'NOT_FOUND');
		if (existing && expectedEtag && etag(existing) !== expectedEtag)
			throw new ApiError('File changed in another session', 412, 'CONFLICT');
		data.files = data.files.filter((file) => file.path !== normalized && !file.path.startsWith(`${normalized}/`));
		save(data);
	},
	calendars(): CalendarSummary[] {
		const revision = stableHash(
			JSON.stringify(
				load()
					.events.filter((event) => event.calendarId === 'default')
					.sort((a, b) => a.uid.localeCompare(b.uid)),
			),
		);
		return [{ id: 'default', displayName: testAccountText('calendar'), color: '#0f6fec', ctag: revision }];
	},
	events(calendarId: string, from: string, to: string): CalendarEvent[] {
		const start = Date.parse(from);
		const end = Date.parse(to);
		return load().events.filter(
			(event) => event.calendarId === calendarId && Date.parse(event.end) > start && Date.parse(event.start) < end,
		);
	},
	putEvent(calendarId: string, changes: Partial<CalendarEvent> & { resourceName?: string }): CalendarEvent {
		const data = load();
		if (!validCalendarId(calendarId)) throw new ApiError('Invalid calendar identifier', 400, 'BAD_REQUEST');
		const existing = data.events.find(
			(event) =>
				event.calendarId === calendarId &&
				(changes.resourceName
					? (event as CalendarEvent & { resourceName?: string }).resourceName === changes.resourceName
					: event.uid === changes.uid),
		);
		if (existing && changes.resourceName && changes.uid !== undefined && existing.uid !== changes.uid)
			throw new ApiError('Calendar resource UID does not match', 409, 'CONFLICT');
		if (!existing && changes.etag) throw new ApiError('Calendar event changed in another session', 412, 'CONFLICT');
		const uid = changes.uid ?? existing?.uid ?? id();
		if (existing && (!changes.etag || changes.etag !== existing.etag))
			throw new ApiError('Calendar event changed in another session', 412, 'CONFLICT');
		const candidate: CalendarEvent = {
			uid,
			title: changes.title?.trim() || '(Untitled)',
			start: changes.start ?? now(),
			end: changes.end ?? changes.start ?? now(),
			allDay: changes.allDay ?? false,
			...changes,
			calendarId,
		};
		const event = normalizeLocalEvent(candidate);
		if (!event || Date.parse(event.end) <= Date.parse(event.start))
			throw new ApiError('Invalid local calendar event', 400, 'BAD_REQUEST');
		(event as CalendarEvent & { resourceName?: string }).resourceName = changes.resourceName ?? `local-${id()}.ics`;
		event.etag = `"local-event-${stableHash(JSON.stringify({ ...event, etag: undefined }))}"`;
		if (existing) Object.assign(existing, event);
		else {
			if (data.events.length >= MAX_LOCAL_TEST_EVENTS) throw new Error(testAccountText('storageLimit'));
			data.events.push(event);
		}
		save(data);
		return event;
	},
	deleteEvent(calendarId: string, uid: string, expectedEtag?: string, resourceName?: string): void {
		const data = load();
		const existing = data.events.find(
			(event) =>
				event.calendarId === calendarId &&
				(resourceName
					? (event as CalendarEvent & { resourceName?: string }).resourceName === resourceName
					: event.uid === uid),
		);
		if (!existing) throw new ApiError('Calendar event not found', 404, 'NOT_FOUND');
		if (resourceName && existing.uid !== uid)
			throw new ApiError('Calendar resource UID does not match', 409, 'CONFLICT');
		if (existing && (!expectedEtag || existing.etag !== expectedEtag))
			throw new ApiError('Calendar event changed in another session', 412, 'CONFLICT');
		data.events = data.events.filter((event) => event !== existing);
		save(data);
	},
	notes(
		page = 1,
		archived = false,
		folderId?: string | null,
		limit = 50,
		includeContent = true,
		title?: string,
	): NotePage {
		const safePage = Number.isSafeInteger(page) ? Math.max(1, page) : 1;
		const safeLimit = Number.isSafeInteger(limit) ? Math.min(50, Math.max(1, limit)) : 50;
		if (folderId !== undefined && folderId !== null && !isUuid(folderId))
			throw new ApiError('Invalid note folder', 400, 'BAD_REQUEST');
		const matching = load()
			.notes.filter(
				(note) =>
					note.archived === archived &&
					(folderId === undefined || (note.folderId ?? null) === folderId) &&
					(title === undefined || note.title.localeCompare(title, undefined, { sensitivity: 'accent' }) === 0),
			)
			.sort(
				(a, b) =>
					Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
			);
		const offset = (safePage - 1) * safeLimit;
		const items = matching
			.slice(offset, offset + safeLimit)
			.map((note) => ({ ...note, content: includeContent ? note.content : '' }));
		return {
			items,
			page: safePage,
			pageSize: safeLimit,
			total: matching.length,
			hasMore: offset + safeLimit < matching.length,
		};
	},
	searchNotes(query: string, page = 1) {
		const sorted = [...load().notes].sort(
			(a, b) =>
				Number(a.archived) - Number(b.archived) ||
				Number(b.pinned) - Number(a.pinned) ||
				b.updatedAt.localeCompare(a.updatedAt) ||
				b.id.localeCompare(a.id),
		);
		return searchNotePage(sorted, query, page);
	},
	getNote(noteId: string): Note {
		const note = load().notes.find((item) => item.id === noteId);
		if (!note) throw new ApiError('Note not found', 404, 'NOT_FOUND');
		return note;
	},
	noteFolders(): NoteFolder[] {
		const data = load();
		const noteCounts = new Map<string, number>();
		for (const note of data.notes) {
			if (note.archived || !note.folderId) continue;
			noteCounts.set(note.folderId, (noteCounts.get(note.folderId) ?? 0) + 1);
		}
		return data.folders.map((folder) => ({
			...folder,
			noteCount: noteCounts.get(folder.id) ?? 0,
		}));
	},
	createNoteFolder(name: string, parentId: string | null): NoteFolder {
		const data = load();
		if (data.folders.length >= MAX_LOCAL_TEST_FOLDERS) throw new Error(testAccountText('storageLimit'));
		const normalizedName = name.replace(/\s+/g, ' ').trim();
		if (!validNoteLabel(name, 100) || !normalizedName)
			throw new ApiError('Invalid note folder name', 400, 'BAD_REQUEST');
		if (parentId !== null && !isUuid(parentId)) throw new ApiError('Invalid parent folder', 400, 'BAD_REQUEST');
		if (parentId !== null && !data.folders.some((folder) => folder.id === parentId))
			throw new ApiError('Parent folder not found', 404, 'NOT_FOUND');
		if (
			data.folders.some(
				(folder) =>
					folder.parentId === parentId && folder.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
			)
		)
			throw new Error(testAccountText('nameConflict'));
		const timestamp = now();
		const folder = {
			id: id(),
			name: normalizedName,
			parentId,
			noteCount: 0,
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		data.folders.push(folder);
		save(data);
		return folder;
	},
	updateNoteFolder(
		folderId: string,
		changes: { name?: string; parentId?: string | null },
		expectedUpdatedAt: string,
	): NoteFolder {
		const data = load();
		if (!isUuid(folderId)) throw new ApiError('Invalid note folder', 400, 'BAD_REQUEST');
		if (changes.parentId !== undefined && changes.parentId !== null && !isUuid(changes.parentId))
			throw new ApiError('Invalid parent folder', 400, 'BAD_REQUEST');
		const folder = data.folders.find((item) => item.id === folderId);
		if (!folder) throw new ApiError('Folder not found', 404, 'NOT_FOUND');
		if (folder.updatedAt !== expectedUpdatedAt)
			throw new ApiError('Note folder changed in another session', 409, 'CONFLICT');
		const name = changes.name === undefined ? folder.name : changes.name.replace(/\s+/g, ' ').trim();
		const parentId = changes.parentId === undefined ? folder.parentId : changes.parentId;
		if (!validNoteLabel(changes.name ?? folder.name, 100) || !name)
			throw new ApiError('Invalid note folder name', 400, 'BAD_REQUEST');
		if (parentId !== null && !data.folders.some((candidate) => candidate.id === parentId))
			throw new ApiError('Parent folder not found', 404, 'NOT_FOUND');
		for (let currentId = parentId; currentId; ) {
			if (currentId === folderId) throw new Error(testAccountText('chooseDestination'));
			currentId = data.folders.find((candidate) => candidate.id === currentId)?.parentId ?? null;
		}
		if (
			data.folders.some(
				(candidate) =>
					candidate.id !== folderId &&
					candidate.parentId === parentId &&
					candidate.name.toLocaleLowerCase() === name.toLocaleLowerCase(),
			)
		)
			throw new Error(testAccountText('nameConflict'));
		Object.assign(
			folder,
			{ name, parentId },
			{
				updatedAt: timestampAfter(folder.updatedAt),
			},
		);
		save(data);
		return folder;
	},
	deleteNoteFolder(folderId: string, expectedUpdatedAt: string): { deleted: boolean } {
		const data = load();
		const existing = data.folders.find((folder) => folder.id === folderId);
		if (!existing) throw new ApiError('Folder not found', 404, 'NOT_FOUND');
		if (existing.updatedAt !== expectedUpdatedAt)
			throw new ApiError('Note folder changed in another session', 409, 'CONFLICT');
		const childNames = new Set<string>();
		for (const child of data.folders.filter((folder) => folder.parentId === folderId)) {
			const key = child.name.toLocaleLowerCase();
			if (
				childNames.has(key) ||
				data.folders.some(
					(sibling) =>
						sibling.id !== folderId &&
						sibling.parentId === existing.parentId &&
						sibling.name.toLocaleLowerCase() === key,
				)
			)
				throw new Error(testAccountText('folderConflict'));
			childNames.add(key);
		}
		data.folders = data.folders.filter((folder) => folder.id !== folderId);
		for (const folder of data.folders) {
			if (folder.parentId !== folderId) continue;
			folder.parentId = existing.parentId;
			folder.updatedAt = timestampAfter(folder.updatedAt);
		}
		for (const note of data.notes) {
			if (note.folderId !== folderId) continue;
			note.folderId = existing.parentId;
			note.updatedAt = timestampAfter(note.updatedAt);
		}
		save(data);
		return { deleted: true };
	},
	createNote(title: string, content: string, folderId?: string | null, requestedId?: string): Note {
		const data = load();
		if (data.notes.length >= MAX_LOCAL_TEST_NOTES) throw new Error(testAccountText('storageLimit'));
		if (
			!validNoteLabel(title, 200) ||
			content.length > MAX_NOTE_BODY_CHARACTERS ||
			!noteMutationRequestFits({
				title,
				content,
				...(folderId ? { folderId } : {}),
				...(requestedId ? { id: requestedId } : {}),
			})
		)
			throw new ApiError('Local note is too large', 413, 'PAYLOAD_TOO_LARGE');
		if (folderId !== undefined && folderId !== null && !isUuid(folderId))
			throw new ApiError('Invalid note folder', 400, 'BAD_REQUEST');
		if (requestedId !== undefined && !isUuid(requestedId))
			throw new ApiError('Invalid note identifier', 400, 'BAD_REQUEST');
		if (requestedId && data.notes.some((note) => note.id === requestedId))
			throw new ApiError('Note already exists', 409, 'CONFLICT');
		const timestamp = now();
		const candidate: Note = {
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
		const note = normalizeNote(candidate);
		if (!note) throw new ApiError('Invalid local note', 400, 'BAD_REQUEST');
		data.notes.unshift(note);
		save(data);
		return note;
	},
	updateNote(
		noteId: string,
		changes: Partial<Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId'>>,
		expectedUpdatedAt?: string,
	): Note {
		const data = load();
		if (!isUuid(noteId)) throw new ApiError('Invalid note identifier', 400, 'BAD_REQUEST');
		const note = data.notes.find((item) => item.id === noteId);
		if (!note) throw new ApiError('Note not found', 404, 'NOT_FOUND');
		if (expectedUpdatedAt !== undefined && note.updatedAt !== expectedUpdatedAt)
			throw new ApiError('Note changed in another session', 409, 'CONFLICT');
		if (!noteMutationRequestFits({ ...changes, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) }))
			throw new ApiError('Local note is too large', 413, 'PAYLOAD_TOO_LARGE');
		const timestamp = timestampAfter(note.updatedAt);
		const accessedAt = changes.title !== undefined || changes.content !== undefined ? timestamp : note.accessedAt;
		const normalized = normalizeNote({ ...note, ...changes, updatedAt: timestamp, accessedAt });
		if (!normalized) throw new ApiError('Invalid local note update', 400, 'BAD_REQUEST');
		Object.assign(note, normalized);
		save(data);
		return note;
	},
	deleteNote(noteId: string, expectedUpdatedAt: string): { deleted: boolean } {
		const data = load();
		const existing = data.notes.find((note) => note.id === noteId);
		if (!existing) throw new ApiError('Note not found', 404, 'NOT_FOUND');
		if (existing && existing.updatedAt !== expectedUpdatedAt)
			throw new ApiError('Note changed in another session', 409, 'CONFLICT');
		data.notes = data.notes.filter((note) => note.id !== noteId);
		save(data);
		return { deleted: true };
	},
	bookmarks(): BookmarkHub | null {
		const file = load().files.find((item) => item.path === BOOKMARK_FILE && item.type === 'file');
		return file ? parseBackup(file.content) : null;
	},
};
