import type { Note, NoteFolder, NotePage } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { registerSessionDataReset } from '../sessionLifecycle';
import { noteFolderMap, noteFolderPath } from './folderTree';
import { MAX_NOTE_PAGE_ITEMS, normalizeNote } from './validation';

const NOTE_LINK_INDEX_TTL_MS = 60_000;
export const MAX_NOTE_LINK_INDEX_TITLES = 64;
const cachedIndexes = new Map<string, { items: Note[]; expiresAt: number }>();
const indexRequests = new Map<string, Promise<Note[]>>();
let cachedNoteCount = 0;

function discardCachedIndex(key: string): void {
	cachedNoteCount -= cachedIndexes.get(key)?.items.length ?? 0;
	cachedIndexes.delete(key);
}

function cacheNoteIndex(key: string, items: Note[]): void {
	discardCachedIndex(key);
	cachedIndexes.set(key, { items, expiresAt: Date.now() + NOTE_LINK_INDEX_TTL_MS });
	cachedNoteCount += items.length;
	while (cachedIndexes.size > MAX_NOTE_LINK_INDEX_TITLES || cachedNoteCount > MAX_NOTE_PAGE_ITEMS)
		discardCachedIndex(cachedIndexes.keys().next().value!);
}

function decodedWikiTarget(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export function normalizeWikiNoteTarget(value: string): string {
	return decodedWikiTarget(value)
		.replaceAll('\\', '/')
		.replace(/\.md$/i, '')
		.replace(/^\/+|\/+$/g, '')
		.trim()
		.toLocaleLowerCase();
}

export function noteWikiPath(note: Note, folders: readonly NoteFolder[] | ReadonlyMap<string, NoteFolder>): string {
	return [...noteFolderPath(folders, note.folderId), { name: note.title }]
		.map((item) => item.name.trim())
		.filter(Boolean)
		.join('/');
}

/** Resolve Obsidian-style shortest paths deterministically when duplicate note titles exist. */
export function resolveWikiNote(
	target: string,
	notes: readonly Note[],
	folders: readonly NoteFolder[],
): Note | undefined {
	const noteTarget = target.split('#', 1)[0] ?? '';
	const normalized = normalizeWikiNoteTarget(noteTarget);
	if (!normalized) return undefined;
	const byId = noteFolderMap(folders);
	const folderPaths = new Map<string | null, string[]>();
	const title = normalized.split('/').at(-1)!;
	let best: { note: Note; path: string; depth: number } | undefined;
	for (const note of notes) {
		const folderId = note.folderId ?? null;
		let folderPath = folderPaths.get(folderId);
		if (!folderPath) {
			folderPath = noteFolderPath(byId, folderId)
				.map((folder) => folder.name.trim())
				.filter(Boolean);
			folderPaths.set(folderId, folderPath);
		}
		const path = [...folderPath, note.title.trim()].filter(Boolean).join('/');
		if (normalizeWikiNoteTarget(path) === normalized) return note;
		if (normalizeWikiNoteTarget(note.title) !== title) continue;
		const depth = path.split('/').length;
		if (!best || depth < best.depth || (depth === best.depth && path.localeCompare(best.path) < 0))
			best = { note, path, depth };
	}
	return best?.note;
}

async function fetchActiveNoteIndex(
	title: string,
	load: (page: number, title: string) => Promise<NotePage> = (page, value) => api.notesByTitle(value, page),
): Promise<Note[]> {
	const items: Note[] = [];
	const seen = new Set<string>();
	let page = 1;
	let hasMore = true;
	while (hasMore) {
		const next = await load(page, title);
		if (
			next.page !== page ||
			!Number.isSafeInteger(next.pageSize) ||
			next.pageSize < 1 ||
			next.pageSize > 50 ||
			!Number.isSafeInteger(next.total) ||
			next.total < 0 ||
			next.total > MAX_NOTE_PAGE_ITEMS ||
			next.items.length > 50 ||
			typeof next.hasMore !== 'boolean'
		)
			throw new Error('The note link index is invalid');
		for (const candidate of next.items) {
			const note = normalizeNote(candidate);
			if (!note || note.archived || seen.has(note.id)) throw new Error('The note link index contains invalid notes');
			seen.add(note.id);
			items.push(note);
		}
		if (items.length > MAX_NOTE_PAGE_ITEMS || (next.hasMore && next.items.length === 0))
			throw new Error('The note link index exceeds the browser safety limit');
		hasMore = next.hasMore;
		page += 1;
	}
	return items;
}

/** Lazily load exact-title metadata only when an internal link is followed. */
export function loadActiveNoteLinkIndex(target: string, force = false): Promise<Note[]> {
	const title = decodedWikiTarget(target.split('#', 1)[0] ?? '')
		.replaceAll('\\', '/')
		.replace(/\.md$/i, '')
		.split('/')
		.at(-1)
		?.trim();
	if (!title || title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) return Promise.resolve([]);
	const key = title.toLocaleLowerCase();
	const now = Date.now();
	for (const [cachedKey, entry] of cachedIndexes) if (entry.expiresAt <= now) discardCachedIndex(cachedKey);
	const cached = cachedIndexes.get(key);
	if (!force && cached) {
		cachedIndexes.delete(key);
		cachedIndexes.set(key, cached);
		return Promise.resolve(cached.items);
	}
	const pending = indexRequests.get(key);
	if (!force && pending) return pending;
	const request = fetchActiveNoteIndex(title).then((items) => {
		if (indexRequests.get(key) === request) cacheNoteIndex(key, items);
		return items;
	});
	indexRequests.set(key, request);
	return request.finally(() => {
		if (indexRequests.get(key) === request) indexRequests.delete(key);
	});
}

export function resetNoteLinkIndex(): void {
	cachedIndexes.clear();
	cachedNoteCount = 0;
	indexRequests.clear();
}

registerSessionDataReset(resetNoteLinkIndex);
