import { isRecord, isUuid, type Note, type NoteFolder, type NotePage } from '@r2-webdav/shared-types';

export const MAX_NOTE_BODY_CHARACTERS = 2 * 1024 * 1024;
export const MAX_NOTE_MUTATION_BYTES = 2 * 1024 * 1024;
export const MAX_NOTE_PAGE_ITEMS = 20_000;
export const MAX_NOTE_CACHE_CHARACTERS = 4 * 1024 * 1024;
export const MAX_NOTE_FOLDER_DEPTH = 100;

export type NoteMutationRequest = Partial<
	Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId' | 'id'>
> & { expectedUpdatedAt?: string };

const noteRequestEncoder = new TextEncoder();
const INVALID_NOTE_LABEL = /[\u0000-\u001f\u007f-\u009f]/;

export function validNoteLabel(value: unknown, maxCharacters: number): value is string {
	return typeof value === 'string' && value.length <= maxCharacters && !INVALID_NOTE_LABEL.test(value);
}

/** Check the Pages Functions' 2 MiB UTF-8 JSON-body limit before optimistic mutation. */
export function noteMutationRequestFits(value: NoteMutationRequest): boolean {
	// Typical edits stay on this allocation-free fast path. Six bytes per UTF-16
	// code unit covers JSON control/lone-surrogate escaping and UTF-8 encoding.
	let worstCaseBytes = 128;
	for (const candidate of [value.id, value.title, value.content, value.folderId, value.expectedUpdatedAt]) {
		if (typeof candidate === 'string') worstCaseBytes += candidate.length * 6 + 16;
	}
	if (worstCaseBytes <= MAX_NOTE_MUTATION_BYTES) return true;
	try {
		const serialized = JSON.stringify(value);
		if (serialized.length > MAX_NOTE_MUTATION_BYTES) return false;
		// JSON.stringify has already escaped controls and lone surrogates; every
		// remaining UTF-16 code unit uses at most three UTF-8 bytes.
		if (serialized.length * 3 <= MAX_NOTE_MUTATION_BYTES) return true;
		return noteRequestEncoder.encode(serialized).byteLength <= MAX_NOTE_MUTATION_BYTES;
	} catch {
		return false;
	}
}

function validDate(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
}

export function normalizeNote(value: unknown): Note | null {
	if (
		!isRecord(value) ||
		!isUuid(value.id) ||
		!validNoteLabel(value.title, 200) ||
		typeof value.content !== 'string' ||
		value.content.length > MAX_NOTE_BODY_CHARACTERS ||
		!noteMutationRequestFits({ content: value.content }) ||
		typeof value.pinned !== 'boolean' ||
		typeof value.archived !== 'boolean' ||
		!validDate(value.createdAt) ||
		!validDate(value.updatedAt) ||
		!validDate(value.accessedAt) ||
		(value.folderId !== undefined && value.folderId !== null && !isUuid(value.folderId))
	)
		return null;
	return {
		id: value.id,
		title: value.title,
		content: value.content,
		pinned: value.pinned,
		archived: value.archived,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		accessedAt: value.accessedAt,
		...(value.folderId === undefined ? {} : { folderId: value.folderId }),
	};
}

export function normalizeNoteFolders(value: unknown, maxItems = 5_000): NoteFolder[] | null {
	if (!Array.isArray(value) || value.length > maxItems) return null;
	const folders: NoteFolder[] = [];
	const byId = new Map<string, NoteFolder>();
	const siblingNames = new Set<string>();
	for (const candidate of value) {
		if (
			!isRecord(candidate) ||
			!isUuid(candidate.id) ||
			byId.has(candidate.id) ||
			!validNoteLabel(candidate.name, 100) ||
			!candidate.name.trim() ||
			(candidate.parentId !== null && !isUuid(candidate.parentId)) ||
			!Number.isSafeInteger(candidate.noteCount) ||
			(candidate.noteCount as number) < 0 ||
			!validDate(candidate.createdAt) ||
			!validDate(candidate.updatedAt)
		)
			return null;
		const folder: NoteFolder = {
			id: candidate.id,
			name: candidate.name,
			parentId: candidate.parentId,
			noteCount: candidate.noteCount as number,
			createdAt: candidate.createdAt,
			updatedAt: candidate.updatedAt,
		};
		folders.push(folder);
		byId.set(folder.id, folder);
		const siblingKey = `${folder.parentId ?? ''}\0${folder.name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;
		if (siblingNames.has(siblingKey)) return null;
		siblingNames.add(siblingKey);
	}
	for (const folder of folders) if (folder.parentId !== null && !byId.has(folder.parentId)) return null;
	const states = new Map<string, 1 | 2>();
	const depths = new Map<string, number>();
	for (const folder of folders) {
		if (states.get(folder.id) === 2) continue;
		const trail: NoteFolder[] = [];
		let current: NoteFolder | undefined = folder;
		while (current) {
			const state = states.get(current.id);
			if (state === 1) return null;
			if (state === 2) break;
			states.set(current.id, 1);
			trail.push(current);
			current = current.parentId ? byId.get(current.parentId) : undefined;
		}
		let depth = current ? (depths.get(current.id) ?? 0) : 0;
		for (let index = trail.length - 1; index >= 0; index -= 1) {
			depth += 1;
			if (depth > MAX_NOTE_FOLDER_DEPTH) return null;
			states.set(trail[index].id, 2);
			depths.set(trail[index].id, depth);
		}
	}
	return folders;
}

/** Normalize untrusted persistent note data before it reaches rendering and sync code. */
export function normalizeNotePage(value: unknown): NotePage | null {
	if (
		!isRecord(value) ||
		!Array.isArray(value.items) ||
		value.items.length > MAX_NOTE_PAGE_ITEMS ||
		!Number.isSafeInteger(value.page) ||
		(value.page as number) < 1 ||
		!Number.isSafeInteger(value.pageSize) ||
		(value.pageSize as number) < 1 ||
		(value.pageSize as number) > 5_000 ||
		!Number.isSafeInteger(value.total) ||
		(value.total as number) < value.items.length ||
		(value.total as number) > 10_000_000 ||
		typeof value.hasMore !== 'boolean'
	)
		return null;
	const items: Note[] = [];
	const ids = new Set<string>();
	for (const candidate of value.items) {
		const note = normalizeNote(candidate);
		if (!note || ids.has(note.id)) return null;
		ids.add(note.id);
		items.push(note);
	}
	return {
		items,
		page: value.page as number,
		pageSize: value.pageSize as number,
		total: value.total as number,
		hasMore: value.hasMore,
	};
}
