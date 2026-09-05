import { mapConcurrent, type Note, type NotePage } from '@r2-webdav/shared-types';
import { api, ApiError } from '../api/client';
import { errorMessage, pageFromPath, toast } from '../shell';
import { registerSessionDataReset } from '../sessionLifecycle';
import { cacheNotes, cachedNotes, noteCacheKey, persistNotePages } from './cache';
import {
	captureNoteSyncSnapshot,
	noteCommitStates,
	protectedNoteFieldsSince,
	queueNoteCommit,
	releaseNoteSyncSnapshot,
	restoreNoteOutbox,
	trackNoteNetworkOp,
} from './commits';
import { canMoveNoteFolder, noteFolderPath } from './folderTree';
import { currentSelectedNoteId, replaceNotesSidebar } from './page';
import { sortNotes } from './sorting';
import type { NoteChanges } from './outbox';
import {
	archivedNotesData,
	noteContentLoaded,
	noteContentLoading,
	noteExpandedFolders,
	noteFolderMutationVersions,
	noteFolders,
	noteFoldersLoaded,
	currentArchivedNotesRequest,
	nextArchivedNotesRequest,
	noteScopeRequests,
	noteScopesLoaded,
	noteScopesLoading,
	notesData,
	notesSessionVersion,
	selectedNoteFolderId,
	setArchivedNotesData,
	setNoteFolders,
	setNoteFoldersLoaded,
	setNotesData,
	setSelectedNoteFolderId,
	validatedNotePages,
} from './store';
import { mergeRemoteNote, reconcileNoteScope, type ProtectedNoteFields } from './sync';
import { MAX_NOTE_PAGE_ITEMS, normalizeNote, normalizeNoteFolders, noteMutationRequestFits } from './validation';

export function resetNoteScopes(): void {
	noteScopesLoaded.clear();
	noteScopesLoading.clear();
	invalidateRetainedNoteBudget();
}

export function noteScopeKey(folderId: string | null | undefined, archived = false): string {
	if (archived) return 'archive';
	return folderId === null || folderId === undefined ? 'root' : folderId;
}

export function knownNoteFolderIds(): Set<string> {
	return new Set(noteFolders.map((folder) => folder.id));
}

/** Map deleted/unknown folder membership onto root so notes stay visible in the tree. */
export function effectiveNoteFolderId(note: Note): string | null {
	if (note.archived) return null;
	const folderId = note.folderId ?? null;
	if (!folderId) return null;
	return knownNoteFolderIds().has(folderId) ? folderId : null;
}

export function emptyNotePage(): NotePage {
	return { items: [], page: 1, pageSize: 50, total: 0, hasMore: false };
}

export const MAX_NOTE_GLOBAL_ITEMS = MAX_NOTE_PAGE_ITEMS;
export const MAX_NOTE_GLOBAL_CHARACTERS = 16 * 1024 * 1024;

function noteCharacterCount(note: Note): number {
	return (
		128 +
		note.id.length +
		note.title.length +
		note.content.length +
		note.createdAt.length +
		note.updatedAt.length +
		note.accessedAt.length +
		(note.folderId?.length ?? 0)
	);
}

export interface NoteFetchBudget {
	remainingItems: number;
	remainingCharacters: number;
	exemptCosts: ReadonlyMap<string, number>;
	valid: boolean;
}

/** Build a budget from all note objects already retained by active, archive, or commit state. */
export function createNoteFetchBudget(existing: Iterable<Note>, exemptIds: ReadonlySet<string>): NoteFetchBudget {
	const costs = new Map<string, number>();
	for (const note of existing) costs.set(note.id, Math.max(costs.get(note.id) ?? 0, noteCharacterCount(note)));
	let characters = 0;
	for (const cost of costs.values()) characters += cost;
	return {
		remainingItems: Math.max(0, MAX_NOTE_GLOBAL_ITEMS - costs.size),
		remainingCharacters: Math.max(0, MAX_NOTE_GLOBAL_CHARACTERS - characters),
		exemptCosts: new Map([...costs].filter(([id]) => exemptIds.has(id))),
		valid: costs.size <= MAX_NOTE_GLOBAL_ITEMS && characters <= MAX_NOTE_GLOBAL_CHARACTERS,
	};
}

export function noteCollectionWithinBudget(notes: Iterable<Note>): boolean {
	return createNoteFetchBudget(notes, new Set()).valid;
}

let noteContentAccessEpoch = 0;
const noteContentAccess = new Map<string, number>();
let retainedBudgetSnapshot: { items: number; characters: number } | null = null;

export function invalidateRetainedNoteBudget(): void {
	retainedBudgetSnapshot = null;
}

export function touchNoteContent(noteId: string): void {
	noteContentAccess.set(noteId, ++noteContentAccessEpoch);
}

function noteCommitNeedsContent(noteId: string): boolean {
	const state = noteCommitStates.get(noteId);
	return Boolean(
		state && (state.pending || state.inflight || state.active || state.blocked || state.conflicted || state.paused),
	);
}

/** Evict refetchable bodies before retained active/archive pages can exceed the global memory budget. */
export function trimRetainedNoteContent(protectedIds: ReadonlySet<string> = new Set()): boolean {
	const objects = [...new Set(retainedNotes())];
	const objectsById = new Map<string, Note[]>();
	for (const note of objects) {
		const copies = objectsById.get(note.id);
		if (copies) copies.push(note);
		else objectsById.set(note.id, [note]);
	}
	// Deleted/replaced notes must not leave one access timestamp per id alive
	// for the entire browser session.
	for (const id of noteContentAccess.keys()) if (!objectsById.has(id)) noteContentAccess.delete(id);
	for (const id of noteContentLoaded) if (!objectsById.has(id)) noteContentLoaded.delete(id);
	const itemCount = objectsById.size;
	let characters = objects.reduce((total, note) => total + noteCharacterCount(note), 0);
	if (itemCount <= MAX_NOTE_GLOBAL_ITEMS && characters <= MAX_NOTE_GLOBAL_CHARACTERS) {
		retainedBudgetSnapshot = { items: itemCount, characters };
		return true;
	}
	const selectedId = currentSelectedNoteId();
	const candidates = [...objectsById.keys()]
		.filter(
			(id) =>
				id !== selectedId &&
				!protectedIds.has(id) &&
				!noteCommitNeedsContent(id) &&
				objectsById.get(id)!.some((note) => note.content.length > 0),
		)
		.sort((left, right) => (noteContentAccess.get(left) ?? 0) - (noteContentAccess.get(right) ?? 0));
	for (const id of candidates) {
		for (const note of objectsById.get(id)!) {
			if (!note.content) continue;
			characters -= note.content.length;
			note.content = '';
		}
		noteContentLoaded.delete(id);
		noteContentAccess.delete(id);
		if (itemCount <= MAX_NOTE_GLOBAL_ITEMS && characters <= MAX_NOTE_GLOBAL_CHARACTERS) {
			retainedBudgetSnapshot = { items: itemCount, characters };
			return true;
		}
	}
	retainedBudgetSnapshot = { items: itemCount, characters };
	return itemCount <= MAX_NOTE_GLOBAL_ITEMS && characters <= MAX_NOTE_GLOBAL_CHARACTERS;
}

function applyRetainedNoteBudgetDelta(previous: Note, updated: Note, protectedIds: ReadonlySet<string>): boolean {
	if (!retainedBudgetSnapshot) return trimRetainedNoteContent(protectedIds);
	retainedBudgetSnapshot.characters += noteCharacterCount(updated) - noteCharacterCount(previous);
	if (
		retainedBudgetSnapshot.items <= MAX_NOTE_GLOBAL_ITEMS &&
		retainedBudgetSnapshot.characters <= MAX_NOTE_GLOBAL_CHARACTERS
	)
		return true;
	return trimRetainedNoteContent(protectedIds);
}

function retainedNotes(): Note[] {
	return [
		...(notesData?.items ?? []),
		...(archivedNotesData?.items ?? []),
		...[...noteCommitStates.values()].map((state) => state.note),
	];
}

export function canRetainAdditionalNote(note: Note): boolean {
	return noteCollectionWithinBudget([...retainedNotes(), note]);
}

function noteFetchBudget(folderId: string | null | undefined, archived: boolean): NoteFetchBudget {
	const retained = retainedNotes();
	const exemptIds = new Set(
		retained
			.filter((note) => (archived ? note.archived : !note.archived && (note.folderId ?? null) === (folderId ?? null)))
			.map((note) => note.id),
	);
	return createNoteFetchBudget(retained, exemptIds);
}

let noteIndexLoadTail = Promise.resolve();

async function serializeNoteIndexLoad<T>(operation: () => Promise<T>): Promise<T> {
	const previous = noteIndexLoadTail;
	let release!: () => void;
	noteIndexLoadTail = new Promise<void>((resolve) => {
		release = resolve;
	});
	await previous;
	try {
		return await operation();
	} finally {
		release();
	}
}

const noteContentRequests = new Map<string, { session: number; promise: Promise<Note> }>();

export function mergeNotesIntoPage(page: NotePage, incoming: Note[], markContentLoaded: boolean): void {
	invalidateRetainedNoteBudget();
	const byId = new Map(page.items.map((note) => [note.id, note]));
	for (const note of incoming) {
		const existing = byId.get(note.id);
		if (existing) {
			mergeRemoteNote(existing, note, undefined, !markContentLoaded && noteContentLoaded.has(existing.id));
			if (markContentLoaded) noteContentLoaded.add(existing.id);
		} else {
			page.items.push(note);
			byId.set(note.id, note);
			if (markContentLoaded) noteContentLoaded.add(note.id);
			else if (note.content) noteContentLoaded.add(note.id);
		}
	}
	sortNotes(page.items);
	page.total = Math.max(page.total, page.items.length);
	page.hasMore = false;
	if (markContentLoaded) {
		const protectedIds = new Set(incoming.map((note) => note.id));
		for (const id of protectedIds) touchNoteContent(id);
		if (!trimRetainedNoteContent(protectedIds))
			throw new ApiError('Loaded note bodies exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
	}
}

/** A metadata version change invalidates its cached body before adopting the new CAS version. */
function invalidateChangedNoteContent(incoming: Note[], protectedFields: ProtectedNoteFields): void {
	const byId = new Map(retainedNotes().map((note) => [note.id, note]));
	const selectedId = currentSelectedNoteId();
	for (const remote of incoming) {
		const existing = byId.get(remote.id);
		if (
			existing &&
			existing.id !== selectedId &&
			existing.updatedAt !== remote.updatedAt &&
			!protectedFields.get(remote.id)?.size
		)
			noteContentLoaded.delete(remote.id);
	}
}

export async function fetchNoteScopePages(
	folderId: string | null | undefined,
	archived: boolean,
	budget: NoteFetchBudget = createNoteFetchBudget([], new Set()),
): Promise<{ items: Note[]; total: number }> {
	const session = notesSessionVersion;
	if (!budget.valid)
		throw new ApiError('Loaded notes already exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
	const items: Note[] = [];
	let page = 1;
	let total = 0;
	let hasMore = true;
	const seen = new Set<string>();
	let addedItems = 0;
	let addedCharacters = 0;
	// Active tree scopes pass folderId null (root) or uuid. Archive passes undefined (no folder filter).
	const scopeFolder = archived ? undefined : folderId;
	while (hasMore) {
		const next = await api.notes(page, archived, scopeFolder, { limit: 50, content: false });
		if (session !== notesSessionVersion) throw new DOMException('The note session ended', 'AbortError');
		if (
			next.page !== page ||
			!Number.isSafeInteger(next.pageSize) ||
			next.pageSize < 1 ||
			next.pageSize > 50 ||
			!Number.isSafeInteger(next.total) ||
			next.total < 0 ||
			next.items.length > 50 ||
			typeof next.hasMore !== 'boolean'
		)
			throw new ApiError('The server returned an invalid note page', 502);
		if (next.total > Math.min(MAX_NOTE_PAGE_ITEMS, budget.remainingItems + budget.exemptCosts.size))
			throw new ApiError('Loaded notes exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
		for (const candidate of next.items) {
			const note = normalizeNote(candidate);
			if (!note || seen.has(note.id)) throw new ApiError('The server returned duplicate or invalid notes', 502);
			const cost = noteCharacterCount(note);
			const previousCost = budget.exemptCosts.get(note.id);
			const characterIncrease = previousCost === undefined ? cost : Math.max(0, cost - previousCost);
			if (
				(previousCost === undefined && addedItems >= budget.remainingItems) ||
				addedCharacters + characterIncrease > budget.remainingCharacters
			)
				throw new ApiError('Loaded notes exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
			seen.add(note.id);
			if (previousCost === undefined) addedItems += 1;
			addedCharacters += characterIncrease;
			items.push(note);
		}
		total = next.total;
		hasMore = next.hasMore;
		if (hasMore && (items.length >= MAX_NOTE_PAGE_ITEMS || next.items.length === 0))
			throw new ApiError(
				`This note scope exceeds the ${MAX_NOTE_PAGE_ITEMS}-note browser safety limit`,
				413,
				'PAYLOAD_TOO_LARGE',
			);
		page += 1;
	}
	return { items, total };
}

export async function ensureFolderNotesLoaded(folderId: string | null, force = false): Promise<void> {
	const session = notesSessionVersion;
	const scope = noteScopeKey(folderId, false);
	if (!force && noteScopesLoaded.has(scope)) return;
	if (noteScopesLoading.has(scope)) return;
	const request = (noteScopeRequests.get(scope) ?? 0) + 1;
	noteScopeRequests.set(scope, request);
	const syncSnapshot = captureNoteSyncSnapshot();
	noteScopesLoading.add(scope);
	if (notesData && pageFromPath() === 'notes') replaceNotesSidebar(notesData, currentSelectedNoteId());
	try {
		await serializeNoteIndexLoad(async () => {
			if (session !== notesSessionVersion) return;
			const { items, total } = await fetchNoteScopePages(folderId, false, noteFetchBudget(folderId, false));
			if (session !== notesSessionVersion || noteScopeRequests.get(scope) !== request) return;
			if (!noteCollectionWithinBudget([...retainedNotes(), ...items]))
				throw new ApiError('Loaded notes exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
			if (!notesData) setNotesData(emptyNotePage());
			const known = knownNoteFolderIds();
			// Heal orphans first so they participate in the root scope instead of vanishing.
			for (const note of notesData!.items) {
				if (note.folderId && !known.has(note.folderId)) {
					// Queue through the normal commit path so the heal is tracked, retried,
					// and protected from stale snapshots like any other local mutation.
					optimisticallyUpdateNote(notesData!, note, { folderId: null });
				}
			}
			// Apply the remote snapshot plus every local mutation that happened while it was in flight.
			invalidateRetainedNoteBudget();
			const protectedFields = protectedNoteFieldsSince(syncSnapshot);
			invalidateChangedNoteContent(items, protectedFields);
			notesData!.items = reconcileNoteScope(notesData!.items, items, folderId, protectedFields, noteContentLoaded);
			restoreNoteOutbox(notesData!);
			sortNotes(notesData!.items);
			notesData!.total = Math.max(total, notesData!.items.length);
			noteScopesLoaded.add(scope);
			cacheNotes(notesData!, false);
			if (pageFromPath() === 'notes' && notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		});
	} catch (error) {
		if (session === notesSessionVersion) toast(errorMessage(error));
	} finally {
		releaseNoteSyncSnapshot(syncSnapshot);
		if (session === notesSessionVersion && noteScopeRequests.get(scope) === request) {
			noteScopesLoading.delete(scope);
			if (pageFromPath() === 'notes' && notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		}
	}
}

export async function hydrateExpandedNoteScopes(force = false): Promise<void> {
	const session = notesSessionVersion;
	await ensureFolderNotesLoaded(null, force);
	if (session !== notesSessionVersion) return;
	const known = knownNoteFolderIds();
	const expanded = [...noteExpandedFolders].filter((folderId) => known.has(folderId));
	await mapConcurrent(expanded, 4, async (folderId) => {
		if (pageFromPath() !== 'notes') return;
		await ensureFolderNotesLoaded(folderId, force);
	});
}

export async function ensureNoteContent(note: Note): Promise<Note> {
	const session = notesSessionVersion;
	if (noteContentLoaded.has(note.id)) {
		touchNoteContent(note.id);
		return note;
	}
	const pending = noteContentRequests.get(note.id);
	if (pending?.session === session) return pending.promise;

	const syncSnapshot = captureNoteSyncSnapshot();
	const request = (async () => {
		noteContentLoading.add(note.id);
		try {
			const full = await api.getNote(note.id);
			if (session !== notesSessionVersion) return note;
			// A cache/scope refresh may replace the row while its body is loading.
			// Hydrate every retained copy so the shared loaded flag never describes
			// only a detached object.
			const copies = [...new Set([note, ...retainedNotes().filter((item) => item.id === note.id)])];
			const previousContent = copies.map((item) => item.content);
			invalidateRetainedNoteBudget();
			const protectedFields = protectedNoteFieldsSince(syncSnapshot).get(note.id);
			for (const item of copies) mergeRemoteNote(item, full, protectedFields);
			noteContentLoaded.add(note.id);
			touchNoteContent(note.id);
			if (!trimRetainedNoteContent(new Set([note.id]))) {
				copies.forEach((item, index) => {
					item.content = previousContent[index];
				});
				noteContentLoaded.delete(note.id);
				throw new ApiError('Loaded note bodies exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
			}
			if (!note.archived && notesData) cacheNotes(notesData, false);
			if (note.archived && archivedNotesData) cacheNotes(archivedNotesData, true);
			return note;
		} catch (error) {
			if (session === notesSessionVersion) toast(errorMessage(error));
			return note;
		} finally {
			releaseNoteSyncSnapshot(syncSnapshot);
			if (session === notesSessionVersion) noteContentLoading.delete(note.id);
			if (noteContentRequests.get(note.id)?.session === session) noteContentRequests.delete(note.id);
		}
	})();
	noteContentRequests.set(note.id, { session, promise: request });
	return request;
}

/** Resolve navigation reads against current rows and local edits, including saves acknowledged mid-request. */
export async function fetchNoteForNavigation(noteId: string, isCurrent = () => true): Promise<Note | null> {
	const session = notesSessionVersion;
	const snapshot = captureNoteSyncSnapshot();
	try {
		const remote = await api.getNote(noteId);
		if (session !== notesSessionVersion || !isCurrent()) return null;
		const existing = retainedNotes().find((item) => item.id === noteId);
		if (existing) mergeRemoteNote(existing, remote, protectedNoteFieldsSince(snapshot).get(noteId));
		const note = existing ?? remote;
		if (note.archived && !archivedNotesData) setArchivedNotesData(emptyNotePage());
		if (!note.archived && !notesData) setNotesData(emptyNotePage());
		const target = note.archived ? archivedNotesData! : notesData!;
		const other = note.archived ? notesData : archivedNotesData;
		const otherIndex = other?.items.findIndex((item) => item.id === noteId) ?? -1;
		if (other && otherIndex >= 0) {
			other.items.splice(otherIndex, 1);
			other.total = Math.max(0, other.total - 1);
		}
		mergeNotesIntoPage(target, [note], true);
		return note;
	} finally {
		releaseNoteSyncSnapshot(snapshot);
	}
}

export async function loadNoteFolders(force = false): Promise<void> {
	if (noteFoldersLoaded && !force) return;
	const session = notesSessionVersion;
	try {
		const folders = normalizeNoteFolders(await api.noteFolders());
		if (session !== notesSessionVersion) return;
		if (!folders) throw new ApiError('The server returned invalid note folders', 502, 'INTERNAL_ERROR');
		setNoteFolders(folders);
		setNoteFoldersLoaded(true);
		if (selectedNoteFolderId && !noteFolders.some((folder) => folder.id === selectedNoteFolderId))
			setSelectedNoteFolderId(undefined);
	} catch (error) {
		if (force && session === notesSessionVersion) toast(errorMessage(error));
	}
}

const noteFolderMutationChains = new Map<string, Promise<void>>();

/** Serialize CAS mutations per folder so optimistic UI timestamps never become server validators. */
export function queueNoteFolderMutation<T>(folderId: string, operation: () => Promise<T>): Promise<T> {
	const session = notesSessionVersion;
	const previous = noteFolderMutationChains.get(folderId) ?? Promise.resolve();
	const result = previous
		.catch(() => {})
		.then(() => {
			if (session !== notesSessionVersion) throw new DOMException('The note session ended', 'AbortError');
			return operation();
		});
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	noteFolderMutationChains.set(folderId, settled);
	void settled.finally(() => {
		if (noteFolderMutationChains.get(folderId) === settled) noteFolderMutationChains.delete(folderId);
	});
	return result;
}

export function waitForNoteFolderMutation(folderId: string): Promise<void> {
	return noteFolderMutationChains.get(folderId) ?? Promise.resolve();
}

export function moveNoteFolderOptimistically(folderId: string, parentId: string | null): void {
	const session = notesSessionVersion;
	const folder = noteFolders.find((item) => item.id === folderId);
	if (!folder || parentId === (folder.parentId ?? null) || !canMoveNoteFolder(noteFolders, folderId, parentId)) return;
	const previousParentId = folder.parentId ?? null;
	const version = (noteFolderMutationVersions.get(folderId) ?? 0) + 1;
	noteFolderMutationVersions.set(folderId, version);
	folder.parentId = parentId;
	for (const ancestor of noteFolderPath(noteFolders, parentId)) noteExpandedFolders.add(ancestor.id);
	noteExpandedFolders.add(folder.id);
	if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
	void trackNoteNetworkOp(
		queueNoteFolderMutation(folderId, async () => {
			const current = noteFolders.find((item) => item.id === folderId);
			if (!current) throw new Error('Folder no longer exists');
			const updated = await api.updateNoteFolder(folderId, { parentId }, current.updatedAt);
			if (session !== notesSessionVersion) return;
			const latest = noteFolders.find((item) => item.id === folderId);
			if (latest) {
				const optimisticParent = latest.parentId;
				Object.assign(latest, updated);
				if (noteFolderMutationVersions.get(folderId) !== version) latest.parentId = optimisticParent;
			}
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		}),
	).catch((error) => {
		if (session === notesSessionVersion && noteFolderMutationVersions.get(folderId) === version) {
			const current = noteFolders.find((item) => item.id === folderId);
			if (current) current.parentId = previousParentId;
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			toast(errorMessage(error));
		}
	});
}

export function updateNoteFolderCounts(previous: Note, updated: Note): void {
	if (!previous.archived && previous.folderId) {
		const folder = noteFolders.find((item) => item.id === previous.folderId);
		if (folder) folder.noteCount = Math.max(0, folder.noteCount - 1);
	}
	if (!updated.archived && updated.folderId) {
		const folder = noteFolders.find((item) => item.id === updated.folderId);
		if (folder) folder.noteCount += 1;
	}
}

export function optimisticallyUpdateNote(data: NotePage, note: Note, changes: NoteChanges): boolean {
	const previous = { ...note };
	if (!noteMutationRequestFits({ ...changes, expectedUpdatedAt: previous.updatedAt })) {
		toast('This edit exceeds the 2 MiB note request limit. Reduce the note before saving additional changes.');
		return false;
	}
	const dataIsArchived = data === archivedNotesData;
	Object.assign(note, changes, { updatedAt: new Date().toISOString() });
	if (!applyRetainedNoteBudgetDelta(previous, note, new Set([note.id]))) {
		Object.assign(note, previous);
		toast('Loaded note bodies exceed the 16 MiB browser safety limit. Finish syncing another draft first.');
		return false;
	}
	touchNoteContent(note.id);
	if (previous.folderId !== note.folderId || previous.archived !== note.archived)
		updateNoteFolderCounts(previous, note);
	const index = data.items.findIndex((item) => item.id === note.id);
	// Folder selection only marks the active folder for new notes; the tree always
	// keeps uncategorized root notes and other folders visible.
	const leftCurrentView = note.archived !== dataIsArchived;
	if (index >= 0 && leftCurrentView) {
		data.items.splice(index, 1);
		data.total = Math.max(0, data.total - 1);
	}
	if (previous.archived !== note.archived) {
		const target = note.archived ? archivedNotesData : notesData;
		const visibleInTarget = true;
		if (target && target !== data && visibleInTarget && !target.items.some((item) => item.id === note.id)) {
			target.items.push(note);
			target.total += 1;
			sortNotes(target.items);
		}
	}
	sortNotes(data.items);
	queueNoteCommit(data, note, changes, previous.updatedAt);
	if (previous.folderId !== note.folderId) {
		// A single moved note must not mark an unloaded destination scope as complete.
		const target = noteScopeKey(note.folderId ?? null, false);
		if (noteScopesLoaded.has(target)) {
			// Destination already fully indexed; membership update is enough.
		} else if (noteExpandedFolders.has(note.folderId ?? '') || note.folderId == null) {
			void ensureFolderNotesLoaded(note.folderId ?? null);
		}
	}
	persistNotePages();
	return leftCurrentView;
}

export function mergePendingNoteStates(data: NotePage, archived: boolean, folderId: string | null | undefined): void {
	restoreNoteOutbox(data);
	const remoteById = new Map(data.items.map((note) => [note.id, note]));
	const removeIds = new Set<string>();
	for (const state of noteCommitStates.values()) {
		if (!state.pending && !state.active) continue;
		const remote = remoteById.get(state.note.id);
		const visible =
			state.note.archived === archived && (folderId === undefined || (state.note.folderId ?? null) === folderId);
		if (remote && visible) {
			Object.assign(remote, state.inflight ?? {}, state.pending ?? {}, { updatedAt: state.note.updatedAt });
			state.note = remote;
			state.data = data;
		} else if (remote && !visible) removeIds.add(remote.id);
	}
	if (removeIds.size) {
		data.items = data.items.filter((note) => !removeIds.has(note.id));
		data.total = Math.max(0, data.total - removeIds.size);
	}
	sortNotes(data.items);
}

export async function loadArchivedNotes(force = false): Promise<void> {
	const session = notesSessionVersion;
	let cached = force ? null : (archivedNotesData ?? cachedNotes(true, undefined));
	if (cached) {
		mergePendingNoteStates(cached, true, undefined);
		if (!noteCollectionWithinBudget([...(notesData?.items ?? []), ...cached.items])) cached = null;
		else {
			invalidateRetainedNoteBudget();
			setArchivedNotesData(cached);
			if (notesData && pageFromPath() === 'notes') replaceNotesSidebar(notesData, currentSelectedNoteId());
		}
	}
	const cacheKey = noteCacheKey(true, undefined);
	if (!force && noteScopesLoaded.has('archive') && cached) return;
	if (!force && validatedNotePages.has(cacheKey) && cached && noteScopesLoaded.has('archive')) return;
	validatedNotePages.add(cacheKey);
	const request = nextArchivedNotesRequest();
	const syncSnapshot = captureNoteSyncSnapshot();
	noteScopesLoading.add('archive');
	try {
		await serializeNoteIndexLoad(async () => {
			if (session !== notesSessionVersion) return;
			const { items, total } = await fetchNoteScopePages(undefined, true, noteFetchBudget(undefined, true));
			if (request !== currentArchivedNotesRequest() || pageFromPath() !== 'notes') return;
			if (!noteCollectionWithinBudget([...retainedNotes(), ...items]))
				throw new ApiError('Loaded notes exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
			const page = emptyNotePage();
			const protectedFields = protectedNoteFieldsSince(syncSnapshot);
			invalidateChangedNoteContent(items, protectedFields);
			// Reuse hydrated objects, and retain mutations acknowledged after this
			// request began even when the older archive snapshot omits them.
			page.items = reconcileNoteScope(
				[...new Map(retainedNotes().map((note) => [note.id, note])).values()],
				items,
				null,
				protectedFields,
				noteContentLoaded,
				true,
			).filter((note) => note.archived);
			invalidateRetainedNoteBudget();
			page.total = total;
			mergePendingNoteStates(page, true, undefined);
			if (!noteCollectionWithinBudget([...(notesData?.items ?? []), ...page.items]))
				throw new ApiError('Loaded notes exceed the browser safety limit', 413, 'PAYLOAD_TOO_LARGE');
			setArchivedNotesData(page);
			noteScopesLoaded.add('archive');
			cacheNotes(page, true, undefined);
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		});
	} catch (error) {
		if (session !== notesSessionVersion) return;
		validatedNotePages.delete(cacheKey);
		if (!cached) toast(errorMessage(error));
	} finally {
		releaseNoteSyncSnapshot(syncSnapshot);
		if (request === currentArchivedNotesRequest()) noteScopesLoading.delete('archive');
	}
}

registerSessionDataReset(() => {
	noteContentRequests.clear();
	noteContentAccess.clear();
	noteFolderMutationChains.clear();
	noteIndexLoadTail = Promise.resolve();
	invalidateRetainedNoteBudget();
});
