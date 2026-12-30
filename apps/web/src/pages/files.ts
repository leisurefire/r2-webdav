import { invalidateBookmarkFile } from '../bookmarks/store';
import { filesText } from '../i18n/files';
import { dateFormatter, formatNumber } from '../i18n/format';
import {
	FILE_STORAGE_ROOT,
	isRecord,
	isUuid,
	mapConcurrent,
	validFilePathSegment,
	type FileEntry,
	type FileListing,
} from '@r2-webdav/shared-types';
import '../styles/files.css';
import { api, ApiError } from '../api/client';
import {
	confirmAction,
	errorMessage,
	html,
	loadingMarkup,
	navigate,
	pageFromPath,
	refreshIcons,
	shell,
	sidebarContext,
	toast,
} from '../shell';
import { t } from '../i18n';
import { replacementMessage, uploadResultMessage } from './fileMessages';
import {
	actionMenuMarkup,
	buttonMarkup,
	collapseTreeBranch,
	controlButtonMarkup,
	emptyStateMarkup,
	errorBannerMarkup,
	expandTreeBranch,
	iconButtonMarkup,
	iconMarkup,
	iconToolbarMarkup,
	inputMarkup,
	menuItemMarkup,
	openTextDialog,
	showTreePathHighlight,
	textareaMarkup,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { spinnerMarkup } from '../ui/markup';
import { withControlsBusy } from '../ui/controls';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { chooseFileDestination } from './fileDestination';
import { canPreview, fileExtension, previewContentType, previewLimit } from './filePreview';
import { registerSessionDataReset } from '../sessionLifecycle';
import { bindCollectionResults } from '../ui/collectionResults';
import { bindCollectionTools } from '../ui/collectionView';
import { collectionSearchMarkup, prepareCollectionPaint } from '../ui/collectionSearch';
import {
	fileTools,
	fileViewPreferences,
	fileViewToolsMarkup,
	saveFileViewPreferences,
	sortedFileEntries,
} from './fileView';

export { canPreview, fileExtension, previewContentType, previewLimit } from './filePreview';

export let currentPath = '';
const fileCache = new Map<string, FileListing>();
const fileCacheWeights = new Map<string, { entries: number; characters: number }>();
const listingRequests = new Map<string, Promise<FileListing | null>>();
const validatedFilePaths = new Set<string>();
const fileValidatedAt = new Map<string, number>();
const MAX_FILE_CACHE_ENTRIES = 100;
export const MAX_FILE_CACHE_TOTAL_LISTING_ENTRIES = 20_000;
export const MAX_FILE_CACHE_CHARACTERS = 4 * 1024 * 1024;
let fileCacheTotalListingEntries = 0;
let fileCacheCharacters = 0;
const FILE_REVALIDATE_AFTER_MS = 30_000;
const fileExpandedPaths = new Set<string>(['']);
const fileTreeLoadingPaths = new Set<string>();
let directoryLoadCleanup: (() => void) | null = null;
let filesRenderRequest = 0;
let fileTreeExpansionPending: string | null = null;
let fileTreeHighlightPending: string | null = null;
export interface FileUploadProgress {
	targetPath: string;
	names: string[];
	progress: number[];
	finished: number;
	errors: string[];
}
let activeUpload: FileUploadProgress | null = null;
let fileSessionGeneration = 0;
let filePage = { path: '', index: 0 };
let fileSearchQuery = '';
registerSessionDataReset(() => {
	fileSearchQuery = '';
	filePage = { path: '', index: 0 };
	fileSessionGeneration += 1;
	filesRenderRequest += 1;
	directoryLoadCleanup?.();
	directoryLoadCleanup = null;
	currentPath = '';
	for (const path of fileCache.keys()) forgetFileListing(path);
	fileCacheWeights.clear();
	fileCacheTotalListingEntries = 0;
	fileCacheCharacters = 0;
	validatedFilePaths.clear();
	listingRequests.clear();
	fileValidatedAt.clear();
	fileExpandedPaths.clear();
	fileExpandedPaths.add('');
	fileTreeLoadingPaths.clear();
	fileTreeExpansionPending = null;
	fileTreeHighlightPending = null;
	activeUpload = null;
});

export function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let value = size / 1024;
	let index = 0;
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024;
		index += 1;
	}
	return `${formatNumber(value, { minimumFractionDigits: value < 10 ? 1 : 0, maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[index]}`;
}

export function fileIcon(entry: FileEntry): string {
	if (entry.type === 'directory') return 'folder';
	if (entry.contentType?.startsWith('image/')) return 'image';
	if (entry.contentType?.startsWith('video/')) return 'film';
	if (entry.contentType?.startsWith('audio/')) return 'music';
	const ext = fileExtension(entry.name);
	if (['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return 'archive';
	if (['xlsx', 'xls', 'csv', 'ods'].includes(ext)) return 'file-spreadsheet';
	if (['json', 'xml', 'js', 'ts', 'css', 'html', 'py', 'rs'].includes(ext)) return 'file-code';
	if (entry.contentType?.startsWith('text/') || ['md', 'txt', 'pdf', 'doc', 'docx'].includes(ext)) return 'file-text';
	return 'file';
}

export function breadcrumbMarkup(path: string): string {
	const parts = path ? path.split('/') : [];
	let built = '';
	const crumbs = [
		controlButtonMarkup({
			content: filesText('root'),
			className: `crumb ${parts.length ? '' : 'current'}`,
			attributes: { 'data-path': '', 'aria-current': parts.length ? undefined : 'page' },
		}),
	];
	parts.forEach((part, index) => {
		built = built ? `${built}/${part}` : part;
		crumbs.push(iconMarkup('chevron-right', 'crumb-separator'));
		crumbs.push(
			controlButtonMarkup({
				content: html(part),
				className: `crumb ${index === parts.length - 1 ? 'current' : ''}`,
				attributes: { 'data-path': built, 'aria-current': index === parts.length - 1 ? 'page' : undefined },
			}),
		);
	});
	return crumbs.join('');
}

function fileToolsMarkup(className?: string): string {
	const uploadLabel = filesText('upload');
	const mkdirLabel = filesText('newFolder');
	const syncLabel = filesText('sync');
	return iconToolbarMarkup(
		[
			{
				icon: 'upload',
				label: uploadLabel,
				attributes: { 'data-files-upload': true, 'data-command-id': 'files.upload' },
			},
			{
				icon: 'folder-plus',
				label: mkdirLabel,
				attributes: { 'data-files-mkdir': true, 'data-command-id': 'files.new-folder' },
			},
			{
				icon: 'refresh-cw',
				label: syncLabel,
				attributes: { 'data-files-refresh': true, 'data-command-id': 'files.refresh' },
			},
		],
		className,
	);
}

export function fileSidebarMarkup(): string {
	const directCurrentChild = (path: string): { path: string; name: string } | null => {
		if (!currentPath || currentPath === path || (path && !currentPath.startsWith(`${path}/`))) return null;
		const remainder = path ? currentPath.slice(path.length + 1) : currentPath;
		const name = remainder.split('/')[0];
		return name ? { name, path: path ? `${path}/${name}` : name } : null;
	};
	const childFolders = (path: string): Array<{ path: string; name: string }> => {
		const known = (cachedFiles(path)?.entries ?? [])
			.filter((entry) => entry.type === 'directory')
			.map((entry) => ({ path: entry.path, name: entry.name }));
		const currentChild = directCurrentChild(path);
		if (currentChild && !known.some((entry) => entry.path === currentChild.path)) known.unshift(currentChild);
		return known;
	};
	const renderFolder = (path: string, name: string, depth: number): string => {
		const expanded = fileExpandedPaths.has(path);
		const children = expanded ? childFolders(path) : [];
		const loading = fileTreeLoadingPaths.has(path);
		const row = controlButtonMarkup({
			content: `${treeLeadingMarkup(path === '' ? 'database' : expanded ? 'folder-open' : 'folder', expanded, loading)}<span>${html(name)}</span>`,
			className: 'collection-tree-row',
			attributes: { 'data-file-tree-path': path },
		});
		return `<div class="file-tree-node note-tree-node note-folder-card ${path === currentPath ? 'active' : ''} ${expanded ? 'expanded' : ''}" style="--tree-depth:${depth}">${row}${expanded && children.length ? `<div class="notes-tree-children">${children.map((child) => renderFolder(child.path, child.name, depth + 1)).join('')}</div>` : ''}</div>`;
	};
	return workspaceSidebarMarkup({
		label: t('files'),
		ariaLabel: filesText('tree'),
		tools: fileToolsMarkup(),
		body: renderFolder('', filesText('root'), 0),
		treeClass: 'file-folder-tree',
		treeAttributes: { 'data-file-tree': true },
	});
}

function expandFilePath(path: string): void {
	fileExpandedPaths.add('');
	let built = '';
	for (const part of path.split('/').filter(Boolean)) {
		built = built ? `${built}/${part}` : part;
		fileExpandedPaths.add(built);
	}
}

export function openFileDirectory(path: string, expand = true): void {
	directoryLoadCleanup?.();
	if (expand) expandFilePath(path);
	const showLoading = !validatedFilePaths.has(path);
	if (showLoading) fileTreeLoadingPaths.add(path);
	const row = [...document.querySelectorAll<HTMLElement>('[data-file-tree-path]')].find(
		(item) => item.dataset.fileTreePath === path,
	);
	if (row && showLoading) {
		const leading = row.querySelector<HTMLElement>('.note-tree-leading');
		const original = leading?.innerHTML ?? '';
		if (leading) {
			leading.innerHTML = spinnerMarkup;
			row.classList.add('loading');
		}
		directoryLoadCleanup = () => {
			fileTreeLoadingPaths.delete(path);
			if (row.isConnected && original) {
				const currentLeading = row.querySelector<HTMLElement>('.note-tree-leading');
				if (currentLeading) currentLeading.innerHTML = original;
				row.classList.remove('loading');
				refreshIcons();
			}
		};
	} else if (showLoading)
		directoryLoadCleanup = () => {
			fileTreeLoadingPaths.delete(path);
		};
	else directoryLoadCleanup = null;
	currentPath = path;
	void renderFiles();
}

export function fileCacheKey(path: string): string {
	return `r2_files_${encodeURIComponent(path || 'root')}`;
}

const filePathEncoder = new TextEncoder();

function canonicalFilePath(path: string, allowRoot: boolean): boolean {
	if (
		(!allowRoot && !path) ||
		path.length > 4_096 ||
		path !== path.trim() ||
		path.startsWith('/') ||
		path.endsWith('/') ||
		filePathEncoder.encode(path ? `${FILE_STORAGE_ROOT}/${path}` : FILE_STORAGE_ROOT).byteLength > 1024
	)
		return false;
	if (!path) return true;
	const parts = path.split('/');
	return parts.every(validFilePathSegment);
}

export function validFileName(name: string): boolean {
	return validFilePathSegment(name);
}

export function pdfPreviewMarkup(objectUrl: string, name: string): string {
	return `<iframe class="file-pdf-preview" sandbox src="${html(objectUrl)}" title="${html(name)}"></iframe>`;
}

export function normalizeCachedFileListing(value: unknown, expectedPath: string): FileListing | null {
	if (
		!canonicalFilePath(expectedPath, true) ||
		!isRecord(value) ||
		value.path !== expectedPath ||
		!Array.isArray(value.entries)
	)
		return null;
	if (value.entries.length > 5_000) return null;
	const entries: FileEntry[] = [];
	const names = new Set<string>();
	const paths = new Set<string>();
	for (const item of value.entries) {
		if (
			!isRecord(item) ||
			typeof item.name !== 'string' ||
			!item.name ||
			item.name.length > 1_024 ||
			!canonicalFilePath(item.name, false) ||
			item.name.includes('/') ||
			typeof item.path !== 'string' ||
			!item.path ||
			item.path.length > 4_096 ||
			!canonicalFilePath(item.path, false) ||
			item.path !== (expectedPath ? `${expectedPath}/${item.name}` : item.name) ||
			(item.type !== 'file' && item.type !== 'directory') ||
			typeof item.size !== 'number' ||
			!Number.isFinite(item.size) ||
			item.size < 0 ||
			typeof item.modifiedAt !== 'string' ||
			!Number.isFinite(Date.parse(item.modifiedAt)) ||
			typeof item.etag !== 'string' ||
			item.etag.length > 1_024 ||
			(item.contentType !== undefined && (typeof item.contentType !== 'string' || item.contentType.length > 1_024))
		)
			return null;
		if (names.has(item.name) || paths.has(item.path)) return null;
		names.add(item.name);
		paths.add(item.path);
		entries.push({
			name: item.name,
			path: item.path,
			type: item.type,
			size: item.size,
			modifiedAt: item.modifiedAt,
			etag: item.etag,
			...(typeof item.contentType === 'string' ? { contentType: item.contentType } : {}),
		});
	}
	return { path: expectedPath, entries };
}

function fileListingCharacters(listing: FileListing): number {
	let characters = listing.path.length + 32;
	for (const entry of listing.entries)
		characters +=
			entry.name.length +
			entry.path.length +
			entry.modifiedAt.length +
			entry.etag.length +
			(entry.contentType?.length ?? 0) +
			64;
	return characters;
}

function forgetFileListing(path: string): void {
	fileCache.delete(path);
	const weight = fileCacheWeights.get(path);
	if (weight) {
		fileCacheTotalListingEntries -= weight.entries;
		fileCacheCharacters -= weight.characters;
		fileCacheWeights.delete(path);
	}
	validatedFilePaths.delete(path);
	fileValidatedAt.delete(path);
	fileTreeLoadingPaths.delete(path);
	if (path && path !== currentPath && !currentPath.startsWith(`${path}/`)) fileExpandedPaths.delete(path);
	tryRemoveLocalStorage(fileCacheKey(path));
	tryRemoveLocalStorage(`${fileCacheKey(path)}_time`);
}

function rememberFileListing(listing: FileListing): boolean {
	const previous = fileCacheWeights.get(listing.path);
	if (previous) {
		fileCacheTotalListingEntries -= previous.entries;
		fileCacheCharacters -= previous.characters;
	}
	fileCache.delete(listing.path);
	const weight = { entries: listing.entries.length, characters: fileListingCharacters(listing) };
	fileCache.set(listing.path, listing);
	fileCacheWeights.set(listing.path, weight);
	fileCacheTotalListingEntries += weight.entries;
	fileCacheCharacters += weight.characters;
	while (
		fileCache.size > MAX_FILE_CACHE_ENTRIES ||
		fileCacheTotalListingEntries > MAX_FILE_CACHE_TOTAL_LISTING_ENTRIES ||
		fileCacheCharacters > MAX_FILE_CACHE_CHARACTERS
	) {
		const oldestPath = fileCache.keys().next().value as string | undefined;
		if (oldestPath === undefined) break;
		forgetFileListing(oldestPath);
	}
	return fileCache.has(listing.path);
}

export function fileCacheStats(): { directories: number; entries: number; characters: number } {
	return {
		directories: fileCache.size,
		entries: fileCacheTotalListingEntries,
		characters: fileCacheCharacters,
	};
}

export function cachedFiles(path: string): FileListing | null {
	const cached = fileCache.get(path);
	if (cached) {
		// Updating LRU order must not rescan every entry in a cached directory.
		fileCache.delete(path);
		fileCache.set(path, cached);
		return cached;
	}
	try {
		const cacheKey = fileCacheKey(path);
		const stored = tryGetLocalStorage(cacheKey);
		if (stored && stored.length > MAX_FILE_CACHE_CHARACTERS) throw new Error('File cache exceeds its size limit');
		const listing = normalizeCachedFileListing(JSON.parse(stored ?? 'null') as unknown, path);
		if (listing) {
			rememberFileListing(listing);
			const storedAt = Number(tryGetLocalStorage(`${cacheKey}_time`) ?? 0);
			if (Number.isFinite(storedAt) && storedAt > 0) fileValidatedAt.set(path, storedAt);
		} else if (stored !== null) {
			tryRemoveLocalStorage(cacheKey);
			tryRemoveLocalStorage(`${cacheKey}_time`);
		}
		return listing;
	} catch {
		tryRemoveLocalStorage(fileCacheKey(path));
		tryRemoveLocalStorage(`${fileCacheKey(path)}_time`);
		return null;
	}
}

export function cacheFiles(listing: FileListing): void {
	const normalized = normalizeCachedFileListing(listing, listing.path);
	if (normalized) storeFileListing(normalized, Date.now());
}

function storeFileListing(normalized: FileListing, timestamp: number): void {
	if (!rememberFileListing(normalized)) return;
	fileValidatedAt.set(normalized.path, timestamp);
	const serialized = JSON.stringify(normalized);
	if (serialized.length > MAX_FILE_CACHE_CHARACTERS || !trySetLocalStorage(fileCacheKey(normalized.path), serialized)) {
		tryRemoveLocalStorage(fileCacheKey(normalized.path));
		tryRemoveLocalStorage(`${fileCacheKey(normalized.path)}_time`);
		return;
	}
	trySetLocalStorage(`${fileCacheKey(normalized.path)}_time`, String(timestamp));
}

export async function openFilePreview(entry: FileEntry): Promise<void> {
	if (!canPreview(entry)) {
		await api.download(entry.path);
		return;
	}
	const dialog = createModalDialog('large', 'file-preview-dialog');
	const closeLabel = filesText('close');
	dialog.setAttribute('aria-label', entry.name);
	dialog.innerHTML = `<div class="file-preview-shell"><header class="file-preview-head"><strong>${html(entry.name)}</strong><span class="muted">${formatBytes(entry.size)}</span><span class="toolbar-spacer"></span>${iconButtonMarkup({ icon: 'x', label: closeLabel, attributes: { 'data-preview-close': true } })}</header><div class="file-preview-body"><div class="loading-state">${loadingMarkup()}</div></div></div>`;
	const body = dialog.querySelector<HTMLElement>('.file-preview-body')!;
	let objectUrl: string | null = null;
	let dirty = false;
	let closed = false;
	const previewAbort = new AbortController();
	const requestClose = async () => {
		if (dirty && !(await confirmAction(filesText('discardConfirm'), filesText('discardWarning'), filesText('discard'))))
			return;
		dialog.close();
	};
	dialog.querySelector('[data-preview-close]')?.addEventListener('click', () => void requestClose());
	dialog.addEventListener('cancel', (event) => {
		event.preventDefault();
		void requestClose();
	});
	dialog.addEventListener('click', (event) => {
		if (event.target === dialog) void requestClose();
	});
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!dirty) return;
		event.preventDefault();
		event.returnValue = '';
	};
	window.addEventListener('beforeunload', beforeUnload);
	showModalDialog(dialog, {
		onClose: () => {
			closed = true;
			previewAbort.abort();
			window.removeEventListener('beforeunload', beforeUnload);
			if (objectUrl) {
				URL.revokeObjectURL(objectUrl);
				objectUrl = null;
			}
		},
	});
	refreshIcons();
	try {
		const blob = await api.previewFile(entry.path, entry.etag, previewLimit(entry), previewAbort.signal);
		if (closed) return;
		const type = previewContentType(entry);
		const ext = fileExtension(entry.path);
		if (ext === 'txt' || ext === 'json') {
			let value = await blob.text();
			if (closed) return;
			if (ext === 'json') {
				try {
					value = JSON.stringify(JSON.parse(value), null, 2);
				} catch {
					/* Keep invalid JSON editable. */
				}
			}
			body.innerHTML = `<div class="file-text-editor">${textareaMarkup({ className: 'file-text-source', value, attributes: { spellcheck: 'false', 'aria-label': entry.name } })}<div class="file-preview-actions"><span class="muted" data-file-save-status></span>${buttonMarkup({ label: filesText('saveManually'), icon: 'save', tone: 'primary', attributes: { 'data-file-save': true } })}</div></div>`;
			const source = body.querySelector<HTMLTextAreaElement>('.file-text-source')!;
			let savedValue = source.value;
			source.addEventListener('input', () => {
				dirty = source.value !== savedValue;
			});
			body.querySelector('[data-file-save]')?.addEventListener('click', async () => {
				const button = body.querySelector<HTMLButtonElement>('[data-file-save]')!;
				if (button.disabled) return;
				const status = body.querySelector<HTMLElement>('[data-file-save-status]')!;
				const submittedValue = source.value;
				button.disabled = true;
				status.textContent = filesText('saving');
				try {
					const committedEtag = await api.saveTextFile(entry.path, submittedValue, type, entry.etag);
					entry.etag = committedEtag;
					invalidateBookmarkFile(entry.path);
					savedValue = submittedValue;
					dirty = source.value !== savedValue;
					status.textContent = dirty ? filesText('unsaved') : filesText('saved');
					const parentPath = entry.path.split('/').slice(0, -1).join('/');
					invalidateDirectory(parentPath);
				} catch (error) {
					status.textContent = errorMessage(error);
				} finally {
					button.disabled = false;
				}
			});
		} else if (ext === 'md' || type === 'text/markdown') {
			const value = await blob.text();
			if (closed) return;
			const { renderMarkdown } = await import('../editor/markdownRenderer');
			if (closed) return;
			body.innerHTML = `<article class="file-markdown-preview">${renderMarkdown(value)}</article><div class="file-preview-actions">${buttonMarkup({ label: filesText('moveToNotes'), icon: 'file-down', tone: 'primary', attributes: { 'data-migrate-md': true } })}</div>`;
			body.querySelector<HTMLButtonElement>('[data-migrate-md]')?.addEventListener('click', async (clickEvent) => {
				const migrateButton = clickEvent.currentTarget as HTMLButtonElement;
				if (migrateButton.disabled) return;
				if (!(await confirmAction(filesText('migrateConfirm'), filesText('migrateHint'), filesText('move')))) return;
				migrateButton.disabled = true;
				const migrationKey = `r2_markdown_migration_${encodeURIComponent(entry.path)}_${encodeURIComponent(entry.etag)}`;
				try {
					let migration: { noteId: string; created: boolean };
					try {
						const raw = tryGetLocalStorage(migrationKey);
						const stored = JSON.parse(raw && raw.length <= 512 ? raw : 'null') as typeof migration | null;
						migration =
							stored && isUuid(stored.noteId) && typeof stored.created === 'boolean'
								? stored
								: { noteId: crypto.randomUUID(), created: false };
					} catch {
						migration = { noteId: crypto.randomUUID(), created: false };
					}
					const noteTitle = entry.name.replace(/\.md$/i, '') || 'Untitled note';
					let verified = false;
					for (let attempt = 0; attempt < 3 && !verified; attempt += 1) {
						trySetLocalStorage(migrationKey, JSON.stringify(migration));
						if (!migration.created) {
							try {
								await api.createNote(noteTitle, value, undefined, migration.noteId);
							} catch (error) {
								// A lost create response is safe only after the deterministic
								// destination is fetched and its complete content is verified.
								if (!(error instanceof ApiError && error.status === 409)) throw error;
							}
						}
						try {
							const destination = await api.getNote(migration.noteId);
							verified = destination.title === noteTitle && destination.content === value;
						} catch (error) {
							if (!(error instanceof ApiError && error.status === 404)) throw error;
						}
						if (!verified) migration = { noteId: crypto.randomUUID(), created: false };
					}
					if (!verified) throw new Error(filesText('unverified'));
					migration.created = true;
					trySetLocalStorage(migrationKey, JSON.stringify(migration));
					try {
						await api.deleteFile(entry.path, entry.etag);
					} catch (error) {
						toast(filesText('deleteFailed', { reason: errorMessage(error) }));
						return;
					}
					tryRemoveLocalStorage(migrationKey);
					invalidateDirectory(entry.path.split('/').slice(0, -1).join('/'));
					await api.clearFilePreview(entry.path);
					dialog.close();
					toast(filesText('migrated'));
					navigate('/notes');
				} catch (error) {
					toast(errorMessage(error));
				} finally {
					if (migrateButton.isConnected) migrateButton.disabled = false;
				}
			});
		} else if (type.startsWith('image/')) {
			objectUrl = URL.createObjectURL(blob);
			body.innerHTML = `<div class="file-binary-preview"><img src="${objectUrl}" alt="${html(entry.name)}"></div>`;
		} else if (type.startsWith('audio/')) {
			objectUrl = URL.createObjectURL(blob);
			body.innerHTML = `<div class="file-binary-preview"><audio controls src="${objectUrl}"></audio></div>`;
		} else if (type.startsWith('video/')) {
			objectUrl = URL.createObjectURL(blob);
			body.innerHTML = `<div class="file-binary-preview"><video controls src="${objectUrl}"></video></div>`;
		} else if (type === 'application/pdf') {
			objectUrl = URL.createObjectURL(blob);
			body.innerHTML = pdfPreviewMarkup(objectUrl, entry.name);
		} else {
			body.innerHTML = `${emptyStateMarkup(filesText('unsupported'), {
				icon: 'file',
				className: 'empty-state--fill',
			})}<div class="file-preview-actions">${buttonMarkup({ label: filesText('downloadFile'), icon: 'download', tone: 'primary', attributes: { 'data-preview-download': true } })}</div>`;
			body.querySelector('[data-preview-download]')?.addEventListener('click', () => {
				void api.download(entry.path).catch((error) => toast(errorMessage(error)));
			});
		}
		refreshIcons();
	} catch (error) {
		if (closed) return;
		body.innerHTML = errorBannerMarkup(errorMessage(error));
	}
}

export function uploadStatusMarkup(upload: FileUploadProgress | null = activeUpload): string {
	if (!upload) return '';
	const total = upload.progress.reduce((sum, value) => sum + value, 0) / Math.max(1, upload.progress.length);
	const progress = Math.round(total * 100);
	const destination = upload.targetPath || filesText('root');
	const progressLabel = filesText('progress', { progress: progress });
	return `<div class="file-upload-progress" role="status" aria-live="polite"><div><strong>${filesText('uploading')} ${upload.finished}/${upload.names.length}</strong><span>${filesText('destination')} · ${html(destination)}</span></div><div class="progress-wrap" role="progressbar" aria-label="${progressLabel}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><div class="progress-bar" style="width:${progress}%"></div></div></div>`;
}

function paintUploadStatus(): void {
	const status = document.querySelector<HTMLElement>('#upload-status');
	if (status) status.innerHTML = uploadStatusMarkup();
}

export function paintFiles(listing: FileListing, preferences = fileViewPreferences()): void {
	const sessionGeneration = fileSessionGeneration;
	const content = document.querySelector<HTMLDivElement>('#page-content');
	if (!content || pageFromPath() !== 'files' || listing.path !== currentPath) return;
	if (filePage.path !== listing.path) {
		filePage = { path: listing.path, index: 0 };
		fileSearchQuery = '';
	}
	const context = sidebarContext();
	const location = filePage;
	const restore = prepareCollectionPaint(content, context, location, () => {
		if (location === filePage) paintFiles(listing, preferences);
	});
	if (!restore) return;
	const mobileTools = fileToolsMarkup('page-context-tools mobile-only-tools');
	content.innerHTML = `<div class="file-layout"><div class="toolbar workspace-top-row collection-topbar"><div class="collection-location"><nav class="breadcrumbs" aria-label="${filesText('path')}">${breadcrumbMarkup(listing.path)}</nav><span class="collection-count" role="status"></span></div>
			${mobileTools}
			${fileViewToolsMarkup(preferences.view, preferences.sort)}
			${collectionSearchMarkup('files', filesText('search'), fileSearchQuery)}
			${inputMarkup({ type: 'file', attributes: { id: 'file-input', hidden: true, multiple: true } })}
		</div><div id="upload-status">${uploadStatusMarkup()}</div>
		<div class="file-browser-body" data-file-view-mode="${preferences.view}"></div><div class="collection-footer"></div></div>`;
	if (context) context.innerHTML = fileSidebarMarkup();
	refreshIcons();
	const path = content.querySelector<HTMLElement>('.breadcrumbs')!;
	const fileDate = dateFormatter({
		dateStyle: 'short',
		timeStyle: 'short',
	});
	const results = bindCollectionResults(content, {
		scope: 'files',
		location,
		items: sortedFileEntries(listing.entries, preferences.sort),
		query: fileSearchQuery,
		index: filePage.index,
		columns: [filesText('name'), filesText('size'), filesText('modified')],
		searchText: (entry) => entry.name,
		noMatches: filesText('noMatches'),
		empty: {
			message: filesText('empty'),
			icon: 'folder-open',
			action: buttonMarkup({
				label: filesText('upload'),
				icon: 'upload',
				tone: 'primary',
				attributes: { 'data-empty-upload': true },
			}),
		},
		onChange: (query, index) => {
			fileSearchQuery = query;
			filePage.index = index;
		},
		card: (entry) => {
			const items = [
				entry.type === 'file'
					? menuItemMarkup({
							icon: 'download',
							label: filesText('download'),
							attributes: { 'data-download': entry.path },
						})
					: '',
				menuItemMarkup({
					icon: 'pencil',
					label: filesText('rename'),
					attributes: { 'data-rename': entry.path },
				}),
				menuItemMarkup({
					icon: 'folder-input',
					label: filesText('moveTo'),
					attributes: { 'data-file-move': entry.path },
				}),
				menuItemMarkup({
					icon: 'trash-2',
					label: t('delete'),
					className: 'danger',
					attributes: { 'data-delete': entry.path },
				}),
			].join('');
			return `<article class="file-card">
					${controlButtonMarkup({ content: `<span class="file-card-icon"><i data-lucide="${fileIcon(entry)}" aria-hidden="true"></i></span><span class="file-card-copy"><strong>${html(entry.name)}</strong><small class="file-card-meta"><span class="file-card-size">${entry.type === 'file' ? formatBytes(entry.size) : filesText('folder')}</span><time class="file-card-date" datetime="${html(entry.modifiedAt)}">${fileDate.format(new Date(entry.modifiedAt))}</time></small></span>`, className: 'file-card-open', title: entry.name, attributes: { 'data-open': entry.path, 'data-type': entry.type } })}
					${actionMenuMarkup({
						label: filesText('more'),
						items,
						className: 'file-card-actions',
					})}
				</article>`;
		},
		onRender: (browser) => {
			browser.querySelectorAll<HTMLElement>('[data-open]').forEach((item) =>
				item.addEventListener('click', async () => {
					if (item.dataset.type === 'directory') {
						openFileDirectory(item.dataset.open!);
					} else {
						const entry = listing.entries.find((candidate) => candidate.path === item.dataset.open);
						if (entry) await openFilePreview(entry).catch((error) => toast(errorMessage(error)));
					}
				}),
			);
			browser
				.querySelectorAll<HTMLElement>('[data-download]')
				.forEach((item) =>
					item.addEventListener('click', () =>
						api.download(item.dataset.download!).catch((error) => toast(errorMessage(error))),
					),
				);
			browser.querySelectorAll<HTMLElement>('[data-rename]').forEach((item) =>
				item.addEventListener('click', async () => {
					if (item.dataset.busy === 'true') return;
					item.dataset.busy = 'true';
					const source = item.dataset.rename!;
					try {
						const name = await openTextDialog(filesText('rename'), filesText('renameLabel'), source.split('/').at(-1));
						if (!name || sessionGeneration !== fileSessionGeneration) return;
						if (!validFileName(name)) {
							toast(filesText('invalidName'));
							return;
						}
						const parent = source.split('/').slice(0, -1).join('/');
						const destination = parent ? `${parent}/${name}` : name;
						if (destination === source) return;
						const sourceEntry = listing.entries.find((entry) => entry.path === source);
						if (!sourceEntry) return;
						const destinationEntry = listing.entries.find((entry) => entry.path === destination);
						let overwrite = false;
						if (destinationEntry) {
							if (sourceEntry.type === 'directory' || destinationEntry.type === 'directory') {
								toast(filesText('renameFolderConflict'));
								return;
							}
							overwrite = await confirmAction(
								filesText('replaceItem'),
								filesText('replaceHint', { name: destinationEntry.name }),
								filesText('replace'),
							);
							if (!overwrite || sessionGeneration !== fileSessionGeneration) return;
						}
						await api.move(source, destination, sourceEntry.etag, overwrite);
						if (sessionGeneration !== fileSessionGeneration) return;
						invalidateBookmarkFile(source, destination);
						forgetSubtree(source);
						forgetSubtree(destination);
						await Promise.all([api.clearFilePreview(source), api.clearFilePreview(destination)]);
						if (sessionGeneration !== fileSessionGeneration) return;
						toast(filesText('renamed'));
						await reloadDirectory(parent);
					} catch (error) {
						toast(errorMessage(error));
					} finally {
						delete item.dataset.busy;
					}
				}),
			);
			browser.querySelectorAll<HTMLElement>('[data-file-move]').forEach((item) => {
				item.addEventListener('click', async () => {
					if (item.dataset.busy === 'true' || sessionGeneration !== fileSessionGeneration) return;
					const entry = listing.entries.find((candidate) => candidate.path === item.dataset.fileMove);
					if (!entry) return;
					item.dataset.busy = 'true';
					try {
						const destination = await chooseFileDestination(
							entry,
							async (path) => {
								if (sessionGeneration !== fileSessionGeneration) return null;
								if (path === listing.path) return listing;
								const cached = freshDirectory(path) && !listingRequests.has(path) ? cachedFiles(path) : null;
								return cached ?? requestListing(path);
							},
							(path) => canonicalFilePath(path, false),
						);
						if (!destination || sessionGeneration !== fileSessionGeneration) return;
						await api.move(entry.path, destination, entry.etag, false);
						if (sessionGeneration !== fileSessionGeneration) return;
						const target = destination.split('/').slice(0, -1).join('/');
						invalidateBookmarkFile(entry.path, destination);
						invalidateDirectory(target);
						forgetFileListing(target);
						forgetSubtree(destination);
						await Promise.all([api.clearFilePreview(entry.path), api.clearFilePreview(destination)]);
						if (sessionGeneration !== fileSessionGeneration) return;
						toast(filesText('moved', { folder: target || filesText('root') }));
						await reconcileDirectory(listing.path, entry.name, 'delete');
						if (currentPath === target && pageFromPath() === 'files') await renderFiles(true);
					} catch (error) {
						if (sessionGeneration === fileSessionGeneration) toast(errorMessage(error));
					} finally {
						delete item.dataset.busy;
					}
				});
			});
			browser.querySelectorAll<HTMLElement>('[data-delete]').forEach((item) =>
				item.addEventListener('click', async () => {
					if (item.dataset.busy === 'true') return;
					item.dataset.busy = 'true';
					const path = item.dataset.delete!;
					try {
						if (
							!(await confirmAction(
								filesText('deleteConfirm'),
								filesText('deleteHint', { name: path.split('/').at(-1) ?? path }),
								t('delete'),
							))
						)
							return;
						const entry = listing.entries.find((candidate) => candidate.path === path);
						if (sessionGeneration !== fileSessionGeneration) return;
						await api.deleteFile(path, entry?.etag);
						if (sessionGeneration !== fileSessionGeneration) return;
						invalidateBookmarkFile(path);
						await api.clearFilePreview(path);
						toast(filesText('deleted'));
						if (sessionGeneration === fileSessionGeneration)
							await reconcileDirectory(listing.path, path.split('/').at(-1)!, 'delete');
					} catch (error) {
						toast(errorMessage(error));
					} finally {
						delete item.dataset.busy;
					}
				}),
			);
		},
	});
	restore();
	path.scrollLeft = path.scrollWidth;
	content.querySelector('.collection-empty')!.addEventListener('click', (event) => {
		if (event.target instanceof Element && event.target.closest('[data-empty-upload]'))
			content.querySelector<HTMLButtonElement>('[data-files-upload]')?.click();
	});
	bindCollectionTools(content, fileTools(preferences.view, preferences.sort), (view, sort) => {
		if (sort !== preferences.sort) results.reorder(sortedFileEntries(listing.entries, sort));
		preferences.view = view;
		preferences.sort = sort;
		saveFileViewPreferences(preferences);
	});
	if (fileTreeExpansionPending !== null && context) {
		const pendingPath = fileTreeExpansionPending;
		const host = [...context.querySelectorAll<HTMLElement>('[data-file-tree-path]')]
			.find((item) => item.dataset.fileTreePath === pendingPath)
			?.closest('.file-tree-node');
		if (host?.querySelector(':scope > .notes-tree-children')) {
			fileTreeExpansionPending = null;
			requestAnimationFrame(() => expandTreeBranch(host, '.notes-tree-children'));
		}
	}
	if (fileTreeHighlightPending !== null && context) {
		const pendingPath = fileTreeHighlightPending;
		const target = [...context.querySelectorAll<HTMLElement>('[data-file-tree-path]')].find(
			(item) => item.dataset.fileTreePath === pendingPath,
		);
		if (target && validatedFilePaths.has(pendingPath)) {
			fileTreeHighlightPending = null;
			requestAnimationFrame(() => showTreePathHighlight(target));
		}
	}
	content.querySelectorAll<HTMLElement>('[data-path]').forEach((item) =>
		item.addEventListener('click', () => {
			const path = item.dataset.path ?? '';
			fileTreeHighlightPending = path;
			openFileDirectory(path);
		}),
	);
	context?.querySelectorAll<HTMLElement>('[data-file-tree-path]').forEach((item) =>
		item.addEventListener('click', () => {
			const path = item.dataset.fileTreePath ?? '';
			const host = item.closest('.file-tree-node');
			if (path && fileExpandedPaths.has(path)) {
				collapseTreeBranch(host, '.notes-tree-children', () => {
					fileExpandedPaths.delete(path);
					openFileDirectory(path, false);
				});
				return;
			}
			if (path) {
				fileExpandedPaths.add(path);
				fileTreeExpansionPending = path;
			}
			openFileDirectory(path, false);
		}),
	);
	const roots = [content, context].filter((node): node is HTMLElement => Boolean(node));
	const bindAll = (selector: string, handler: (event: Event) => void) => {
		for (const root of roots) {
			root.querySelectorAll(selector).forEach((node) => node.addEventListener('click', handler));
		}
	};
	bindAll('[data-files-mkdir]', async () => {
		const targetPath = currentPath;
		const name = await openTextDialog(filesText('newFolder'), filesText('folderName'));
		if (name === null || sessionGeneration !== fileSessionGeneration) return;
		if (!validFileName(name)) {
			toast(filesText('invalidFolder'));
			return;
		}
		try {
			const result = await api.mkdir(targetPath ? `${targetPath}/${name}` : name);
			if (sessionGeneration === fileSessionGeneration) await reconcileDirectory(targetPath, name, 'create', result);
		} catch (error) {
			toast(errorMessage(error));
		}
	});
	bindAll('[data-files-upload]', () => {
		if (activeUpload) {
			toast(filesText('wait'));
			return;
		}
		content.querySelector<HTMLInputElement>('#file-input')?.click();
	});
	content.querySelector<HTMLInputElement>('#file-input')?.addEventListener('change', async (event) => {
		if (activeUpload) return;
		const input = event.target as HTMLInputElement;
		const files = [...(input.files ?? [])];
		input.value = '';
		if (!files.length) return;
		if (files.length > 1_000) {
			toast(filesText('uploadLimit'));
			return;
		}
		if (files.some((file) => !validFileName(file.name))) {
			toast(filesText('invalidUpload'));
			return;
		}
		const selectedNames = new Set(files.map((file) => file.name));
		if (selectedNames.size !== files.length) {
			toast(filesText('duplicates'));
			return;
		}
		const targetPath = currentPath;
		const existingByName = new Map(listing.entries.map((entry) => [entry.name, entry]));
		const existingTargets = files.flatMap((file) => {
			const entry = existingByName.get(file.name);
			return entry ? [entry] : [];
		});
		if (existingTargets.some((entry) => entry.type === 'directory')) {
			toast(filesText('folderConflict'));
			return;
		}
		if (
			existingTargets.length &&
			!(await confirmAction(
				filesText('replaceFiles'),
				replacementMessage(existingTargets.length),
				filesText('replace'),
			))
		)
			return;
		if (activeUpload || sessionGeneration !== fileSessionGeneration) return;
		const upload: FileUploadProgress = {
			targetPath,
			names: files.map((file) => file.name),
			progress: files.map(() => 0),
			finished: 0,
			errors: [],
		};
		activeUpload = upload;
		paintUploadStatus();
		await mapConcurrent(files, 3, async (file, index) => {
			if (activeUpload !== upload) return;
			const path = targetPath ? `${targetPath}/${file.name}` : file.name;
			try {
				await api.upload(
					path,
					file,
					(value) => {
						if (activeUpload !== upload) return;
						upload.progress[index] = value;
						paintUploadStatus();
					},
					existingByName.get(file.name)?.etag,
				);
				if (activeUpload === upload) invalidateBookmarkFile(path);
			} catch (error) {
				if (activeUpload === upload) upload.errors.push(`${file.name}: ${errorMessage(error)}`);
			} finally {
				if (activeUpload === upload) {
					upload.progress[index] = 1;
					upload.finished += 1;
					paintUploadStatus();
				}
			}
		});
		if (activeUpload !== upload) return;
		const errors = upload.errors;
		activeUpload = null;
		paintUploadStatus();
		toast(uploadResultMessage(files.length - errors.length, errors));
		await reloadDirectory(targetPath);
	});
	bindAll('[data-files-refresh]', () => {
		const buttons = roots.flatMap((root) => [...root.querySelectorAll<HTMLButtonElement>('[data-files-refresh]')]);
		void withControlsBusy(buttons, () => renderFiles(true));
	});
}

function invalidateDirectory(path: string): void {
	listingRequests.delete(path);
	validatedFilePaths.delete(path);
	fileValidatedAt.delete(path);
}

function forgetSubtree(path: string): void {
	for (const key of new Set([path, ...fileCache.keys(), ...listingRequests.keys()])) {
		if (key !== path && !key.startsWith(`${path}/`)) continue;
		invalidateDirectory(key);
		forgetFileListing(key);
	}
}

function freshDirectory(path: string): boolean {
	const age = Date.now() - (fileValidatedAt.get(path) ?? 0);
	return validatedFilePaths.has(path) && age >= 0 && age < FILE_REVALIDATE_AFTER_MS;
}

// A confirmed mutation can patch a fresh snapshot without extending its freshness window.
// Older Workers without version metadata and racing reads fall back to revalidation.
async function reconcileDirectory(
	path: string,
	name: string,
	change: 'create' | 'delete',
	result?: unknown,
): Promise<void> {
	const cached = fileCache.get(path);
	const timestamp = fileValidatedAt.get(path);
	const target = path ? `${path}/${name}` : name;
	if (change === 'delete') forgetSubtree(target);
	if (cached && timestamp && freshDirectory(path) && !listingRequests.has(path)) {
		const entries = cached.entries.filter((entry) => entry.path !== target);
		if (change === 'create') {
			if (isRecord(result) && typeof result.etag === 'string' && typeof result.modifiedAt === 'string')
				entries.push({
					path: target,
					name,
					type: 'directory',
					size: 0,
					etag: result.etag,
					modifiedAt: result.modifiedAt,
				});
			else return reloadDirectory(path);
		}
		const next = normalizeCachedFileListing({ path, entries }, path);
		if (next) {
			storeFileListing(next, timestamp);
			paintFiles(next);
			return;
		}
	}
	await reloadDirectory(path);
}

async function reloadDirectory(path: string): Promise<void> {
	invalidateDirectory(path);
	if (currentPath === path) await renderFiles(true);
}

function requestListing(path: string): Promise<FileListing | null> {
	const pending = listingRequests.get(path);
	if (pending) return pending;
	const request = api
		.listFiles(path)
		.then((response) => {
			if (listingRequests.get(path) !== request) return null;
			const listing = normalizeCachedFileListing(response, path);
			if (!listing) throw new ApiError('The server returned an invalid file listing', 502, 'INTERNAL_ERROR');
			storeFileListing(listing, Date.now());
			if (fileCache.has(path)) validatedFilePaths.add(path);
			return listing;
		})
		.catch((error: unknown) => {
			if (listingRequests.get(path) !== request) return null;
			throw error;
		})
		.finally(() => {
			if (listingRequests.get(path) === request) listingRequests.delete(path);
		});
	listingRequests.set(path, request);
	return request;
}

export async function renderFiles(forceSync = false): Promise<void> {
	if (pageFromPath() !== 'files') return;
	const request = ++filesRenderRequest;
	const filesNavigationActive = Boolean(document.querySelector('.nav-button.active[data-route="/files"]'));
	if (!filesNavigationActive || !document.querySelector('#page-content')) shell('files');
	const content = document.querySelector<HTMLDivElement>('#page-content')!;
	const cached = cachedFiles(currentPath);
	if (cached && (!forceSync || !content.querySelector('.file-layout'))) paintFiles(cached);
	const stopDirectoryLoading = directoryLoadCleanup;
	const finishDirectoryLoading = () => {
		if (directoryLoadCleanup !== stopDirectoryLoading) return;
		directoryLoadCleanup?.();
		directoryLoadCleanup = null;
	};
	if (!forceSync && cached && !listingRequests.has(currentPath) && freshDirectory(currentPath)) {
		finishDirectoryLoading();
		return;
	}
	const requestedPath = currentPath;
	try {
		const listing = await requestListing(requestedPath);
		if (!listing || request !== filesRenderRequest || requestedPath !== currentPath || pageFromPath() !== 'files')
			return;
		finishDirectoryLoading();
		paintFiles(listing);
	} catch (error) {
		if (request !== filesRenderRequest || requestedPath !== currentPath || pageFromPath() !== 'files') return;
		validatedFilePaths.delete(requestedPath);
		finishDirectoryLoading();
		if (!cached) content.innerHTML = errorBannerMarkup(errorMessage(error));
		else {
			paintFiles(cached);
			toast(errorMessage(error));
		}
	} finally {
		finishDirectoryLoading();
	}
}

function clickFileControl(selector: string): void {
	document.querySelector<HTMLElement>(selector)?.click();
}

document.addEventListener('truespace:command:files-search', () => {
	document.querySelector<HTMLInputElement>('[data-files-search]')?.focus();
});
document.addEventListener('truespace:command:files-upload', () => clickFileControl('[data-files-upload]'));
document.addEventListener('truespace:command:files-new-folder', () => clickFileControl('[data-files-mkdir]'));
document.addEventListener('truespace:command:files-refresh', () => clickFileControl('[data-files-refresh]'));
document.addEventListener('truespace:command:files-parent', () => {
	if (!currentPath) return;
	openFileDirectory(currentPath.split('/').slice(0, -1).join('/'));
});
document.addEventListener('truespace:command:files-rename', () => {
	document.activeElement?.closest('.file-card')?.querySelector<HTMLElement>('[data-rename]')?.click();
});
document.addEventListener('truespace:command:files-delete', () => {
	document.activeElement?.closest('.file-card')?.querySelector<HTMLElement>('[data-delete]')?.click();
});

document.addEventListener('truespace:bookmark-imported', () => {
	invalidateDirectory('');
	forgetFileListing('');
	if (pageFromPath() === 'files' && currentPath === '') void renderFiles(true);
});
