import type { Note, NoteFolder } from '@r2-webdav/shared-types';
import { MAX_NOTE_FOLDER_DEPTH } from './validation';

export interface NoteFolderNode {
	folder: NoteFolder;
	children: NoteFolderNode[];
}

export function noteFolderMap(folders: readonly NoteFolder[]): Map<string, NoteFolder> {
	return new Map(folders.map((folder) => [folder.id, folder]));
}

export function noteFolderPath(
	folders: readonly NoteFolder[] | ReadonlyMap<string, NoteFolder>,
	folderId: string | null | undefined,
): NoteFolder[] {
	if (!folderId) return [];
	const byId = 'get' in folders ? folders : noteFolderMap(folders);
	const path: NoteFolder[] = [];
	const visited = new Set<string>();
	let current = byId.get(folderId);
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return path.reverse();
}

export function noteFolderDescendantIds(folders: NoteFolder[], folderId: string): Set<string> {
	const children = new Map<string, string[]>();
	for (const folder of folders) {
		if (!folder.parentId) continue;
		const siblings = children.get(folder.parentId) ?? [];
		siblings.push(folder.id);
		children.set(folder.parentId, siblings);
	}
	const descendants = new Set<string>();
	const pending = [...(children.get(folderId) ?? [])];
	while (pending.length) {
		const id = pending.pop()!;
		if (descendants.has(id)) continue;
		descendants.add(id);
		pending.push(...(children.get(id) ?? []));
	}
	return descendants;
}

export function canMoveNoteFolder(folders: NoteFolder[], folderId: string, parentId: string | null): boolean {
	const byId = noteFolderMap(folders);
	if (!byId.has(folderId) || parentId === folderId || (parentId !== null && !byId.has(parentId))) return false;
	const children = new Map<string, string[]>();
	for (const folder of folders) {
		if (!folder.parentId) continue;
		const group = children.get(folder.parentId) ?? [];
		group.push(folder.id);
		children.set(folder.parentId, group);
	}
	let subtreeHeight = 1;
	const pending: Array<[string, number]> = [[folderId, 1]];
	const visited = new Set<string>();
	while (pending.length) {
		const [id, depth] = pending.pop()!;
		if (id === parentId) return false;
		if (visited.has(id)) continue;
		visited.add(id);
		subtreeHeight = Math.max(subtreeHeight, depth);
		for (const child of children.get(id) ?? []) pending.push([child, depth + 1]);
	}
	return noteFolderPath(byId, parentId).length + subtreeHeight <= MAX_NOTE_FOLDER_DEPTH;
}

export function canCreateNoteFolder(folders: NoteFolder[], parentId: string | null): boolean {
	if (parentId === null) return true;
	return noteFolderMap(folders).has(parentId) && noteFolderPath(folders, parentId).length < MAX_NOTE_FOLDER_DEPTH;
}

export function buildNoteFolderTree(folders: NoteFolder[]): NoteFolderNode[] {
	const byId = noteFolderMap(folders);
	const nodes = new Map<string, NoteFolderNode>(
		folders.map((folder) => [folder.id, { folder, children: [] }] as [string, NoteFolderNode]),
	);
	const resolved = new Set<string>();
	const cyclic = new Set<string>();
	for (const folder of folders) {
		if (resolved.has(folder.id)) continue;
		const chain: NoteFolder[] = [];
		const positions = new Map<string, number>();
		let current: NoteFolder | undefined = folder;
		while (current && !resolved.has(current.id)) {
			const cycleFrom = positions.get(current.id);
			if (cycleFrom !== undefined) {
				for (let index = cycleFrom; index < chain.length; index += 1) cyclic.add(chain[index].id);
				break;
			}
			positions.set(current.id, chain.length);
			chain.push(current);
			current = current.parentId ? byId.get(current.parentId) : undefined;
		}
		for (const item of chain) resolved.add(item.id);
	}
	const roots: NoteFolderNode[] = [];
	for (const folder of folders) {
		const node = nodes.get(folder.id)!;
		const parent = folder.parentId ? nodes.get(folder.parentId) : undefined;
		const hasValidParent = parent && folder.parentId !== folder.id && !cyclic.has(folder.id);
		if (hasValidParent && byId.has(folder.parentId!)) parent.children.push(node);
		else roots.push(node);
	}
	return roots;
}

/** Group active notes in one pass; missing folders intentionally fall back to root. */
export function groupNotesByFolder(notes: readonly Note[], folders: readonly NoteFolder[]): Map<string | null, Note[]> {
	const known = new Set(folders.map((folder) => folder.id));
	const grouped = new Map<string | null, Note[]>();
	for (const note of notes) {
		if (note.archived) continue;
		const requested = note.folderId ?? null;
		const folderId = requested && known.has(requested) ? requested : null;
		const group = grouped.get(folderId);
		if (group) group.push(note);
		else grouped.set(folderId, [note]);
	}
	return grouped;
}

export function flattenNoteFolderTree(nodes: NoteFolderNode[]): NoteFolderNode[] {
	const flattened: NoteFolderNode[] = [];
	const append = (items: NoteFolderNode[]) => {
		for (const node of items) {
			flattened.push(node);
			append(node.children);
		}
	};
	append(nodes);
	return flattened;
}
