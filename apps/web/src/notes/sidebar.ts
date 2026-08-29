import type { Note, NotePage } from '@r2-webdav/shared-types';
import { api } from '../api/client';
import { closeActionMenus, confirmAction, errorMessage, html, loadingMarkup, pageFromPath, toast } from '../shell';
import { locale, t } from '../i18n';
import {
	actionMenuMarkup,
	collapseTreeBranch,
	expandTreeBranch,
	iconButtonMarkup,
	menuItemMarkup,
	openFolderDialog,
	openTextDialog,
	renderTreeNodes,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { trackNoteNetworkOp } from './commits';
import {
	buildNoteFolderTree,
	canCreateNoteFolder,
	canMoveNoteFolder,
	groupNotesByFolder,
	noteFolderDescendantIds,
	noteFolderPath,
} from './folderTree';
import {
	archivedNotesData,
	archiveExpanded,
	draggingNoteFolderId,
	noteContentLoaded,
	noteExpandedFolders,
	noteFolders,
	noteScopesLoaded,
	noteScopesLoading,
	notesData,
	notesLoadingMore,
	noteSort,
	noteSortValues,
	type NoteSort,
	selectedNoteFolderId,
	setArchiveExpanded,
	setArchivedNotesData,
	setDraggingNoteFolderId,
	setNoteFolders,
	setNoteFoldersLoaded,
	setNoteSort,
	setNotesData,
	setSelectedNoteFolderId,
} from './store';
import { trySetLocalStorage } from '../utils/storage';
import {
	canRetainAdditionalNote,
	emptyNotePage,
	ensureFolderNotesLoaded,
	ensureNoteContent,
	invalidateRetainedNoteBudget,
	knownNoteFolderIds,
	loadArchivedNotes,
	mergeNotesIntoPage,
	moveNoteFolderOptimistically,
	noteScopeKey,
	loadNoteFolders,
	optimisticallyUpdateNote,
	queueNoteFolderMutation,
	waitForNoteFolderMutation,
} from './scope';
import {
	currentSelectedNoteId,
	deleteNote,
	loadMoreNotes,
	paintNotes,
	renderNotes,
	replaceNotesSidebar,
	setNotesTreeScrollTop,
	syncNoteMetadata,
	syncNotePinControls,
} from './controller';
import { sortNotes } from './sorting';
import type { NoteChanges } from './outbox';
import { cacheNotes, invalidateNoteCaches } from './cache';

let noteSearchQuery = '';
const noteFolderActionsInFlight = new Set<string>();

function applyNoteSearch(root: ParentNode = document): void {
	const query = noteSearchQuery.trim().toLocaleLowerCase();
	const notesById = new Map<string, Note>();
	for (const note of notesData?.items ?? []) notesById.set(note.id, note);
	for (const note of archivedNotesData?.items ?? []) notesById.set(note.id, note);
	root.querySelectorAll<HTMLElement>('[data-note-card-id]').forEach((card) => {
		const id = card.dataset.noteCardId;
		const note = id ? notesById.get(id) : undefined;
		card.hidden = Boolean(query && note && !`${note.title}\n${note.content}`.toLocaleLowerCase().includes(query));
	});
}

export function noteSortMenuMarkup(): string {
	const labels: Record<NoteSort, string> =
		locale === 'zh'
			? {
					'name-asc': '文件名 A-Z',
					'name-desc': '文件名 Z-A',
					'modified-desc': '修改时间：新到旧',
					'modified-asc': '修改时间：旧到新',
					'created-desc': '创建时间：新到旧',
					'created-asc': '创建时间：旧到新',
				}
			: {
					'name-asc': 'Name A-Z',
					'name-desc': 'Name Z-A',
					'modified-desc': 'Modified: newest',
					'modified-asc': 'Modified: oldest',
					'created-desc': 'Created: newest',
					'created-asc': 'Created: oldest',
				};
	return actionMenuMarkup({
		label: locale === 'zh' ? '排序方式' : 'Sort notes',
		icon: 'sort-asc',
		className: 'note-sort-menu',
		items: noteSortValues
			.map((value) =>
				menuItemMarkup({
					label: labels[value],
					className: noteSort === value ? 'selected' : undefined,
					trailingIcon: noteSort === value ? 'check' : undefined,
					attributes: {
						'data-note-sort-value': value,
						role: 'menuitemradio',
						'aria-checked': noteSort === value,
					},
				}),
			)
			.join(''),
	});
}

export function noteCardMarkup(note: Note, selected?: Note): string {
	const items = [
		menuItemMarkup({
			icon: 'folder-input',
			label: locale === 'zh' ? '移动到目录' : 'Move to folder',
			attributes: { 'data-note-card-move': note.id },
		}),
		menuItemMarkup({
			icon: note.pinned ? 'pin-off' : 'pin',
			label: note.pinned ? t('unpin') : t('pin'),
			attributes: { 'data-note-card-pin': note.id },
		}),
		menuItemMarkup({
			icon: 'archive',
			label: note.archived ? t('restore') : t('archive'),
			attributes: { 'data-note-card-archive': note.id },
		}),
		menuItemMarkup({
			icon: 'trash-2',
			label: t('delete'),
			className: 'danger',
			attributes: { 'data-note-card-delete': note.id },
		}),
	].join('');
	return `<article class="note-card ${note.id === selected?.id ? 'active' : ''}" draggable="true" data-note-card-id="${html(note.id)}"><button type="button" class="note-card-open" data-note="${html(note.id)}">
		<div class="note-card-title"><span class="note-card-leading" aria-hidden="true"><i data-lucide="${note.pinned ? 'pin' : 'file'}"></i></span><span class="note-card-label">${html(note.title)}</span></div>
	</button>
	${actionMenuMarkup({ label: locale === 'zh' ? '更多操作' : 'More actions', items, className: 'note-card-actions' })}
	</article>`;
}

export function notesFolderSidebarMarkup(data: NotePage, selected?: Note): string {
	const caret = (expanded: boolean) =>
		`<i class="tree-caret-icon" data-lucide="${expanded ? 'chevron-down' : 'chevron-right'}" aria-hidden="true"></i>`;
	const notesByFolder = groupNotesByFolder(data.items, noteFolders);
	const notesFor = (folderId: string | null) => notesByFolder.get(folderId) ?? [];
	type NoteTreeNode = {
		kind: 'folder' | 'note' | 'archive';
		key: string;
		name: string;
		expanded: boolean;
		loading: boolean;
		active: boolean;
		children: NoteTreeNode[];
		note?: Note;
	};
	const noteNodes = (items: Note[]): NoteTreeNode[] =>
		items.map((note) => ({
			kind: 'note',
			key: note.id,
			name: note.title,
			expanded: false,
			loading: false,
			active: note.id === selected?.id,
			children: [],
			note,
		}));
	const rootNotes = notesFor(null);
	// Pinned root notes stay above folders; unpinned root notes stay below folders.
	const pinnedRootNotes = rootNotes.filter((note) => note.pinned);
	const unpinnedRootNotes = rootNotes.filter((note) => !note.pinned);
	const folderNode = (node: ReturnType<typeof buildNoteFolderTree>[number]): NoteTreeNode => {
		const folderNotes = notesFor(node.folder.id);
		const expanded = noteExpandedFolders.has(node.folder.id);
		const scope = noteScopeKey(node.folder.id, false);
		return {
			kind: 'folder',
			key: node.folder.id,
			name: node.folder.name,
			expanded,
			loading: expanded && noteScopesLoading.has(scope),
			active: selectedNoteFolderId === node.folder.id,
			children: [...node.children.map(folderNode), ...noteNodes(folderNotes)],
		};
	};
	const folderTree = buildNoteFolderTree(noteFolders).map(folderNode);
	const archiveTree: NoteTreeNode[] = [
		{
			kind: 'archive',
			key: 'archive',
			name: t('archived'),
			expanded: archiveExpanded,
			loading: false,
			active: false,
			children: archiveExpanded ? noteNodes(archivedNotesData?.items ?? []) : [],
		},
	];
	const renderFolderish = (nodes: NoteTreeNode[]) =>
		renderTreeNodes(
			nodes,
			(node) => node.children,
			(node, depth, children) => {
				if (node.kind === 'note') {
					return node.note ? noteCardMarkup(node.note, selected) : '';
				}
				const folder = node.kind === 'folder';
				const icon = folder
					? treeLeadingMarkup(node.expanded ? 'folder-open' : 'folder', node.expanded, node.loading)
					: caret(node.expanded);
				const actions = folder
					? actionMenuMarkup({
							label: locale === 'zh' ? '更多操作' : 'More actions',
							className: 'note-folder-actions',
							leading: iconButtonMarkup({
								icon: 'plus',
								label: t('newNote'),
								attributes: { 'data-new-note': node.key },
							}),
							items: [
								menuItemMarkup({
									icon: 'folder-input',
									label: locale === 'zh' ? '移动目录' : 'Move folder',
									attributes: { 'data-move-note-folder': node.key },
								}),
								menuItemMarkup({
									icon: 'pencil',
									label: locale === 'zh' ? '重命名' : 'Rename',
									attributes: { 'data-rename-note-folder': node.key },
								}),
								menuItemMarkup({
									icon: 'folder-minus',
									label: locale === 'zh' ? '解散' : 'Dissolve',
									className: 'danger',
									attributes: { 'data-delete-note-folder': node.key },
								}),
							].join(''),
						})
					: '';
				const filter = node.kind === 'archive' ? 'data-note-archived' : `data-note-folder-filter="${html(node.key)}"`;
				const drop = node.kind === 'archive' ? 'archive' : node.key;
				const draggable = folder ? ` draggable="true" data-note-folder-id="${html(node.key)}"` : '';
				return `<div class="note-tree-node ${folder ? 'note-folder-card' : 'note-tree-special'} ${node.kind === 'archive' ? 'archive-tree-item' : ''} ${node.active ? 'active' : ''} ${node.expanded ? 'expanded' : ''}" data-note-folder-drop="${html(drop)}" style="--tree-depth:${depth}"${draggable}><button type="button" class="collection-tree-row" ${filter}>${icon}<span>${html(node.name)}</span></button>${actions}${node.expanded && children ? `<div class="notes-tree-children">${children}</div>` : ''}</div>`;
			},
			0,
			(node) => node.kind === 'note' || node.expanded,
		);
	const rootLoading = noteScopesLoading.has('root') || !noteScopesLoaded.has('root');
	const pinnedRootMarkup = pinnedRootNotes.length
		? `<div class="notes-tree-children notes-tree-root notes-tree-root-pinned" data-note-folder-drop="root">${pinnedRootNotes.map((note) => noteCardMarkup(note, selected)).join('')}</div>`
		: '';
	const unpinnedRootMarkup = `<div class="notes-tree-children notes-tree-root notes-tree-root-unpinned" data-note-folder-drop="root">${unpinnedRootNotes.map((note) => noteCardMarkup(note, selected)).join('')}</div>`;
	const folderMarkup = renderFolderish(folderTree);
	const archiveMarkup = renderFolderish(archiveTree);
	const newFolderLabel = locale === 'zh' ? '新建目录' : 'New folder';
	const refreshLabel = locale === 'zh' ? '同步便签' : 'Sync notes';
	const tools = `<div class="notes-folder-tools sidebar-context-tools">${iconButtonMarkup({ icon: 'plus', label: t('newNote'), attributes: { 'data-new-note': true, 'data-command-id': 'notes.create' } })}${iconButtonMarkup({ icon: 'folder-plus', label: newFolderLabel, attributes: { 'data-new-note-folder': true } })}${noteSortMenuMarkup()}${iconButtonMarkup({ icon: 'refresh-cw', label: refreshLabel, attributes: { 'data-notes-refresh': true, 'data-command-id': 'notes.sync' } })}</div>`;
	return workspaceSidebarMarkup({
		label: locale === 'zh' ? '便签目录' : 'Note folders',
		labelLeading: rootLoading ? treeLeadingMarkup('folder', false, true) : '',
		tools,
		body: `<label class="notes-search"><span class="visually-hidden">${locale === 'zh' ? '搜索便签' : 'Search notes'}</span><input class="input" type="search" data-notes-search data-command-id="notes.search" value="${html(noteSearchQuery)}" placeholder="${locale === 'zh' ? '搜索便签…' : 'Search notes…'}"></label>${pinnedRootMarkup}${folderMarkup}${unpinnedRootMarkup}${archiveMarkup}`,
		treeAttributes: { 'data-notes-tree': true },
		footer: notesLoadingMore ? `<div class="notes-load-status" aria-live="polite">${loadingMarkup(true)}</div>` : '',
	});
}

export function bindNotesFolders(content: HTMLElement, data: NotePage): void {
	const toggleFolder = (value: string, host?: Element | null) => {
		if (value === 'all' || value === 'root') {
			// Root is always visible; only clear the create-target marker.
			setSelectedNoteFolderId(value === 'root' ? null : undefined);
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			void ensureFolderNotesLoaded(null);
			return;
		}
		// Obsidian behavior: click expands a closed folder, click again collapses it.
		// Never auto-switch the open note when toggling folders.
		const collapse = () => {
			noteExpandedFolders.delete(value);
			if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			else void renderNotes(currentSelectedNoteId(), false);
		};
		if (noteExpandedFolders.has(value)) {
			collapseTreeBranch(host, '.notes-tree-children', collapse);
			return;
		}
		noteExpandedFolders.add(value);
		// Remember as create-target only; do not open/select any note.
		setSelectedNoteFolderId(value);
		if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
		else void renderNotes(currentSelectedNoteId(), false);
		const nextHost = document.querySelector(`.note-tree-node[data-note-folder-drop="${CSS.escape(value)}"]`);
		expandTreeBranch(nextHost, '.notes-tree-children');
		// Intent: expanding a folder loads that folder's note index (not global recency).
		void ensureFolderNotesLoaded(value);
	};
	content
		.querySelectorAll<HTMLElement>('[data-note-folder-filter]')
		.forEach((button) =>
			button.addEventListener('click', () =>
				toggleFolder(button.dataset.noteFolderFilter ?? 'all', button.closest('.note-tree-node')),
			),
		);
	content.querySelector('[data-new-note-folder]')?.addEventListener('click', async () => {
		const name = await openTextDialog(
			locale === 'zh' ? '新建便签目录' : 'New note folder',
			locale === 'zh' ? '目录名称' : 'Folder name',
		);
		if (!name) return;
		try {
			const parentId = typeof selectedNoteFolderId === 'string' ? selectedNoteFolderId : null;
			if (!canCreateNoteFolder(noteFolders, parentId)) {
				toast(locale === 'zh' ? '目录层级不能超过 100 层' : 'Folders cannot be nested more than 100 levels');
				return;
			}
			const created = await api.createNoteFolder(name, parentId);
			noteFolders.push(created);
			setNoteFoldersLoaded(true);
			if (parentId) noteExpandedFolders.add(parentId);
			// Stay in the current view instead of jumping into the empty folder,
			// which made the note list look like it was wiped.
			if (notesData) paintNotes(notesData, currentSelectedNoteId());
		} catch (error) {
			toast(errorMessage(error));
		}
	});
	content.querySelectorAll<HTMLElement>('[data-rename-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.renameNoteFolder);
			if (!folder || noteFolderActionsInFlight.has(folder.id)) return;
			noteFolderActionsInFlight.add(folder.id);
			try {
				const name = await openTextDialog(
					locale === 'zh' ? '重命名便签目录' : 'Rename note folder',
					locale === 'zh' ? '目录名称' : 'Folder name',
					folder.name,
				);
				if (!name || name === folder.name) return;
				const updated = await queueNoteFolderMutation(folder.id, () =>
					api.updateNoteFolder(folder.id, { name }, folder.updatedAt),
				);
				Object.assign(folder, updated);
				if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
			} catch (error) {
				toast(errorMessage(error));
			} finally {
				noteFolderActionsInFlight.delete(folder.id);
			}
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-delete-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.deleteNoteFolder);
			if (!folder) return;
			const lockedIds = [
				folder.id,
				...noteFolders.filter((candidate) => candidate.parentId === folder.id).map((candidate) => candidate.id),
			];
			if (lockedIds.some((folderId) => noteFolderActionsInFlight.has(folderId))) return;
			for (const folderId of lockedIds) noteFolderActionsInFlight.add(folderId);
			let rollback:
				| {
						folders: typeof noteFolders;
						notes: Map<Note, Pick<Note, 'folderId' | 'updatedAt'>>;
						expanded: Set<string>;
						scopes: Set<string>;
						selectedFolder: typeof selectedNoteFolderId;
				  }
				| undefined;
			try {
				await Promise.all(lockedIds.map(waitForNoteFolderMutation));
				if (
					!(await confirmAction(
						locale === 'zh' ? '解散便签目录？' : 'Dissolve note folder?',
						locale === 'zh'
							? '目录中的便签和子目录会移到上一级，不会被删除。'
							: 'Notes and subfolders will move up one level and will not be deleted.',
						locale === 'zh' ? '解散' : 'Dissolve',
					))
				)
					return;
				const noteSnapshots = new Map<Note, Pick<Note, 'folderId' | 'updatedAt'>>();
				for (const page of [notesData, archivedNotesData]) {
					for (const note of page?.items ?? []) {
						if (note.folderId === folder.id)
							noteSnapshots.set(note, { folderId: note.folderId, updatedAt: note.updatedAt });
					}
				}
				rollback = {
					folders: noteFolders.map((item) => ({ ...item })),
					notes: noteSnapshots,
					expanded: new Set(noteExpandedFolders),
					scopes: new Set(noteScopesLoaded),
					selectedFolder: selectedNoteFolderId,
				};
				const parentId = folder.parentId;
				const selectedId = currentSelectedNoteId();
				// Optimistic reparent so notes never disappear behind a global page-1 reload.
				if (notesData) {
					for (const note of notesData.items) {
						if (note.folderId === folder.id) note.folderId = parentId;
					}
				}
				for (const child of noteFolders) {
					if (child.parentId === folder.id) child.parentId = parentId;
				}
				if (parentId) {
					const parent = noteFolders.find((item) => item.id === parentId);
					if (parent) parent.noteCount += folder.noteCount;
				}
				setNoteFolders(noteFolders.filter((item) => item.id !== folder.id));
				noteExpandedFolders.delete(folder.id);
				if (parentId) noteExpandedFolders.add(parentId);
				if (selectedNoteFolderId === folder.id) setSelectedNoteFolderId(parentId ?? null);
				noteScopesLoaded.delete(folder.id);
				noteScopesLoaded.delete(noteScopeKey(parentId, false));
				if (notesData) {
					cacheNotes(notesData, false);
					paintNotes(notesData, selectedId);
				}
				await queueNoteFolderMutation(folder.id, () => api.deleteNoteFolder(folder.id, folder.updatedAt));
				await loadNoteFolders(true);
				await ensureFolderNotesLoaded(parentId, true);
				if (notesData) paintNotes(notesData, selectedId);
			} catch (error) {
				if (rollback) {
					setNoteFolders(rollback.folders);
					for (const [note, snapshot] of rollback.notes) Object.assign(note, snapshot);
					noteExpandedFolders.clear();
					for (const folderId of rollback.expanded) noteExpandedFolders.add(folderId);
					noteScopesLoaded.clear();
					for (const scope of rollback.scopes) noteScopesLoaded.add(scope);
					setSelectedNoteFolderId(rollback.selectedFolder);
					if (notesData) {
						cacheNotes(notesData, false);
						paintNotes(notesData, currentSelectedNoteId());
					}
				}
				toast(errorMessage(error));
				invalidateNoteCaches();
				await renderNotes(currentSelectedNoteId(), true);
			} finally {
				for (const folderId of lockedIds) noteFolderActionsInFlight.delete(folderId);
			}
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-move-note-folder]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const folder = noteFolders.find((item) => item.id === button.dataset.moveNoteFolder);
			if (!folder || noteFolderActionsInFlight.has(folder.id)) return;
			noteFolderActionsInFlight.add(folder.id);
			let destination: string | null | undefined;
			try {
				destination = await openFolderDialog(
					locale === 'zh' ? '移动目录' : 'Move folder',
					noteFolders,
					folder.parentId ?? null,
					new Set([folder.id, ...noteFolderDescendantIds(noteFolders, folder.id)]),
				);
			} finally {
				noteFolderActionsInFlight.delete(folder.id);
			}
			if (destination === undefined || destination === (folder.parentId ?? null)) return;
			moveNoteFolderOptimistically(folder.id, destination);
		}),
	);
	const moveNote = (noteId: string, destination: string) => {
		const source = data.items.some((item) => item.id === noteId) ? data : archivedNotesData;
		const note = source?.items.find((item) => item.id === noteId);
		if (!note) return;
		// Reordering inside the same folder is not supported; only cross-folder / archive moves apply.
		if (destination === 'archive') {
			if (note.archived) return;
		} else if (destination === 'root') {
			if (!note.archived && (note.folderId ?? null) === null) return;
		} else if (!note.archived && note.folderId === destination) {
			return;
		}
		const changes: NoteChanges =
			destination === 'archive'
				? { archived: true }
				: { archived: false, folderId: destination === 'root' ? null : destination };
		// optimisticallyUpdateNote bumps updatedAt so the note sorts by edit time in the target folder.
		const leftCurrentView = optimisticallyUpdateNote(source ?? data, note, changes);
		if (typeof changes.folderId === 'string') {
			for (const folder of noteFolderPath(noteFolders, changes.folderId)) noteExpandedFolders.add(folder.id);
		}
		const selectedId = currentSelectedNoteId();
		if (leftCurrentView && selectedId === note.id && notesData) paintNotes(notesData);
		else {
			if (notesData) replaceNotesSidebar(notesData, selectedId);
			if (selectedId === note.id) syncNoteMetadata(note);
		}
	};
	const moveFolder = (folderId: string, destination: string) => {
		const folder = noteFolders.find((item) => item.id === folderId);
		if (!folder || destination === 'archive' || noteFolderActionsInFlight.has(folderId)) return;
		const parentId = destination === 'root' ? null : destination;
		moveNoteFolderOptimistically(folderId, parentId);
	};
	content.querySelectorAll<HTMLElement>('[data-note-folder-id]').forEach((folderNode) => {
		folderNode.addEventListener('dragstart', (event) => {
			if ((event.target as HTMLElement).closest('[data-note-folder-id]') !== folderNode) return;
			if ((event.target as HTMLElement).closest('[data-note-card-id]')) return;
			setDraggingNoteFolderId(folderNode.dataset.noteFolderId ?? null);
			event.dataTransfer?.setData('text/x-truespace-note-folder', draggingNoteFolderId ?? '');
			if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			folderNode.classList.add('dragging');
		});
		folderNode.addEventListener('dragend', () => {
			if (!folderNode.classList.contains('dragging')) return;
			setDraggingNoteFolderId(null);
			folderNode.classList.remove('dragging');
		});
	});
	content.querySelectorAll<HTMLElement>('[data-note-folder-drop]').forEach((target) => {
		target.addEventListener('dragover', (event) => {
			const destination = target.dataset.noteFolderDrop;
			if (
				draggingNoteFolderId &&
				(!destination ||
					destination === 'archive' ||
					(destination !== 'root' && !canMoveNoteFolder(noteFolders, draggingNoteFolderId, destination)))
			)
				return;
			event.preventDefault();
			event.stopPropagation();
			target.classList.add('drag-over');
		});
		target.addEventListener('dragleave', () => target.classList.remove('drag-over'));
		target.addEventListener('drop', (event) => {
			event.preventDefault();
			event.stopPropagation();
			target.classList.remove('drag-over');
			const destination = target.dataset.noteFolderDrop;
			const folderId = event.dataTransfer?.getData('text/x-truespace-note-folder') || draggingNoteFolderId;
			if (folderId && destination && destination !== 'archive') {
				moveFolder(folderId, destination);
				return;
			}
			const noteId = event.dataTransfer?.getData('text/x-truespace-note');
			if (noteId && destination) moveNote(noteId, destination);
		});
	});
	const tree = content.querySelector<HTMLElement>('[data-notes-tree]');
	tree?.addEventListener('dragover', (event) => {
		if ((event.target as HTMLElement).closest('[data-note-folder-drop]')) return;
		event.preventDefault();
		tree.classList.add('root-drag-over');
	});
	tree?.addEventListener('dragleave', (event) => {
		if (!tree.contains(event.relatedTarget as Node | null)) tree.classList.remove('root-drag-over');
	});
	tree?.addEventListener('drop', (event) => {
		if ((event.target as HTMLElement).closest('[data-note-folder-drop]')) return;
		event.preventDefault();
		tree.classList.remove('root-drag-over');
		const folderId = event.dataTransfer?.getData('text/x-truespace-note-folder') || draggingNoteFolderId;
		if (folderId) moveFolder(folderId, 'root');
		else {
			const noteId = event.dataTransfer?.getData('text/x-truespace-note');
			if (noteId) moveNote(noteId, 'root');
		}
	});
}

export function bindNotesNavigation(content: HTMLElement): void {
	content.querySelectorAll<HTMLElement>('[data-note-archived]').forEach((node) =>
		node.addEventListener('click', () => {
			const host = node.closest('.note-tree-node');
			const nextExpanded = !archiveExpanded;
			const apply = () => {
				setArchiveExpanded(nextExpanded);
				if (notesData) replaceNotesSidebar(notesData, currentSelectedNoteId());
				if (nextExpanded) {
					void loadArchivedNotes();
					expandTreeBranch(document.querySelector('.archive-tree-item'), '.notes-tree-children');
				}
			};
			if (archiveExpanded) {
				collapseTreeBranch(host, '.notes-tree-children', apply);
				return;
			}
			apply();
		}),
	);
}

export function bindNoteSidebar(content: HTMLElement, data: NotePage, selected?: Note): void {
	const search = content.querySelector<HTMLInputElement>('[data-notes-search]');
	search?.addEventListener('input', () => {
		noteSearchQuery = search.value;
		document.querySelectorAll<HTMLInputElement>('[data-notes-search]').forEach((input) => {
			if (input !== search) input.value = noteSearchQuery;
		});
		applyNoteSearch();
	});
	applyNoteSearch(content);
	const noteFor = (noteId: string | undefined) =>
		data.items.find((item) => item.id === noteId) ?? archivedNotesData?.items.find((item) => item.id === noteId);
	content.querySelectorAll<HTMLElement>('[data-note]').forEach((node) => {
		node.addEventListener('click', () => {
			const noteId = node.dataset.note;
			const requestedPath = noteId ? `/notes/${encodeURIComponent(noteId)}` : '';
			const note =
				data.items.find((item) => item.id === noteId) ?? archivedNotesData?.items.find((item) => item.id === noteId);
			// Only a note click switches the open document; also reveal its folder.
			if (note) {
				history.pushState({}, '', requestedPath);
				if (note.folderId && knownNoteFolderIds().has(note.folderId)) {
					for (const folder of noteFolderPath(noteFolders, note.folderId)) noteExpandedFolders.add(folder.id);
					setSelectedNoteFolderId(note.folderId);
				} else {
					setSelectedNoteFolderId(null);
				}
				if (note.archived) setArchiveExpanded(true);
				if (noteContentLoaded.has(note.id)) {
					paintNotes(note.archived ? (archivedNotesData ?? data) : (notesData ?? data), note.id, true);
					return;
				}
				// Keep the current document visible while the selected note body is hydrated.
				if (notesData) replaceNotesSidebar(notesData, note.id);
				void ensureNoteContent(note).then((full) => {
					if (location.pathname === requestedPath && pageFromPath() === 'notes' && noteContentLoaded.has(full.id)) {
						paintNotes(full.archived ? (archivedNotesData ?? data) : (notesData ?? data), full.id, true);
					}
				});
				return;
			}
			if (noteId) {
				void api
					.getNote(noteId)
					.then((full) => {
						noteContentLoaded.add(full.id);
						if (full.archived) {
							if (!archivedNotesData) setArchivedNotesData(emptyNotePage());
							mergeNotesIntoPage(archivedNotesData!, [full], true);
							setArchiveExpanded(true);
							paintNotes(notesData ?? emptyNotePage(), full.id, true);
						} else {
							if (!notesData) setNotesData(emptyNotePage());
							mergeNotesIntoPage(notesData!, [full], true);
							paintNotes(notesData!, full.id, true);
						}
					})
					.catch((error) => toast(errorMessage(error)));
			}
		});
	});
	content.querySelectorAll<HTMLElement>('[data-note-card-id]').forEach((card) => {
		card.addEventListener('dragstart', (event) => {
			event.dataTransfer?.setData('text/x-truespace-note', card.dataset.noteCardId!);
			if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
			card.classList.add('dragging');
		});
		card.addEventListener('dragend', () => card.classList.remove('dragging'));
	});
	const updateFromCard = (noteId: string, changes: NoteChanges): void => {
		const source = data.items.some((item) => item.id === noteId) ? data : archivedNotesData;
		const note = source?.items.find((item) => item.id === noteId);
		if (!note) return;
		const leftCurrentView = optimisticallyUpdateNote(source ?? data, note, changes);
		if (typeof changes.folderId === 'string') {
			for (const folder of noteFolderPath(noteFolders, changes.folderId)) noteExpandedFolders.add(folder.id);
		}
		const selectedId = currentSelectedNoteId();
		if (leftCurrentView && selectedId === note.id && notesData) paintNotes(notesData);
		else {
			if (notesData) replaceNotesSidebar(notesData, selectedId);
			if (changes.pinned !== undefined && selectedId === note.id) syncNotePinControls(note);
			if ((changes.folderId !== undefined || changes.archived !== undefined) && selectedId === note.id)
				syncNoteMetadata(note);
		}
	};
	content.querySelectorAll<HTMLElement>('[data-note-card-pin]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardPin);
			if (note) updateFromCard(note.id, { pinned: !note.pinned });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-move]').forEach((button) =>
		button.addEventListener('click', async (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardMove);
			if (!note) return;
			const destination = await openFolderDialog(
				locale === 'zh' ? '移动便签' : 'Move note',
				noteFolders,
				note.folderId ?? null,
			);
			if (destination === undefined || (!note.archived && destination === (note.folderId ?? null))) return;
			updateFromCard(note.id, { archived: false, folderId: destination });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-archive]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardArchive);
			if (note) updateFromCard(note.id, { archived: !note.archived });
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-card-delete]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const note = noteFor(button.dataset.noteCardDelete);
			if (note) void deleteNote(note);
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-note-sort-value]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const value = button.dataset.noteSortValue as NoteSort;
			if (!noteSortValues.includes(value)) return;
			setNoteSort(value);
			trySetLocalStorage('r2_note_sort', value);
			sortNotes(data.items);
			if (archivedNotesData) sortNotes(archivedNotesData.items);
			closeActionMenus();
			paintNotes(notesData ?? data, currentSelectedNoteId());
		}),
	);
	bindNotesFolders(content, data);
	content.querySelectorAll<HTMLElement>('[data-new-note]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			const now = new Date().toISOString();
			const requestedFolderId = button.dataset.newNote?.trim();
			const folderId = requestedFolderId || (typeof selectedNoteFolderId === 'string' ? selectedNoteFolderId : null);
			if (folderId) noteExpandedFolders.add(folderId);
			const note: Note = {
				id: crypto.randomUUID(),
				title: locale === 'zh' ? '无标题便签' : 'Untitled note',
				content: '',
				pinned: false,
				archived: false,
				createdAt: now,
				updatedAt: now,
				accessedAt: now,
				folderId,
			};
			if (!canRetainAdditionalNote(note)) {
				toast(locale === 'zh' ? '便签数据已达到浏览器安全上限' : 'Notes reached the browser safety limit');
				return;
			}
			if (!notesData) {
				setNotesData({ items: [note], page: 1, pageSize: 50, total: 1, hasMore: false });
			} else {
				notesData.items.unshift(note);
				notesData.total += 1;
				sortNotes(notesData.items);
			}
			invalidateRetainedNoteBudget();
			noteContentLoaded.add(note.id);
			if (folderId) {
				const folder = noteFolders.find((item) => item.id === folderId);
				if (folder) folder.noteCount += 1;
			}
			invalidateNoteCaches();
			cacheNotes(notesData!, false);
			paintNotes(notesData!, note.id, true);
			void trackNoteNetworkOp(
				api.createNote(note.title, note.content, folderId, note.id).catch((error) => {
					// Roll back the optimistic note if the server rejects creation.
					if (notesData) {
						notesData.items = notesData.items.filter((item) => item.id !== note.id);
						notesData.total = Math.max(0, notesData.total - 1);
						if (folderId) {
							const folder = noteFolders.find((item) => item.id === folderId);
							if (folder) folder.noteCount = Math.max(0, folder.noteCount - 1);
						}
						cacheNotes(notesData, false);
						paintNotes(notesData, currentSelectedNoteId());
					}
					toast(errorMessage(error));
				}),
			);
		}),
	);
	const list = content.querySelector<HTMLElement>('[data-notes-tree]');
	list?.addEventListener(
		'scroll',
		(event) => {
			setNotesTreeScrollTop(list.scrollTop);
			if (!event.isTrusted || list.scrollHeight - list.scrollTop - list.clientHeight > 120) return;
			void loadMoreNotes(selected?.id, list.scrollTop);
		},
		{ passive: true },
	);
}

document.addEventListener('truespace:command:notes-create', () => {
	document.querySelector<HTMLElement>('[data-new-note]')?.click();
});
document.addEventListener('truespace:command:notes-search', () => {
	document.querySelector<HTMLInputElement>('[data-notes-search]')?.focus();
});
document.addEventListener('truespace:command:notes-sync', () => {
	document.querySelector<HTMLElement>('[data-notes-refresh]')?.click();
});
