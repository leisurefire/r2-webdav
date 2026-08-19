import { isRecord, isUuid, mapConcurrent, type FileEntry, type FileListing } from '@r2-webdav/shared-types';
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
import { locale, t } from '../i18n';
import {
	actionMenuMarkup,
	buttonMarkup,
	collapseTreeBranch,
	emptyStateMarkup,
	errorBannerMarkup,
	expandTreeBranch,
	iconButtonMarkup,
	iconToolbarMarkup,
	menuItemMarkup,
	openTextDialog,
	showTreePathHighlight,
	treeLeadingMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { withControlsBusy } from '../ui/controls';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { canPreview, fileExtension, previewContentType, previewLimit } from './filePreview';

export { canPreview, fileExtension, previewContentType, previewLimit } from './filePreview';

export let currentPath = '';
const fileCache = new Map<string, FileListing>();
const validatedFilePaths = new Set<string>();
const fileValidatedAt = new Map<string, number>();
const MAX_FILE_CACHE_ENTRIES = 100;
const FILE_REVALIDATE_AFTER_MS = 30_000;
const fileExpandedPaths = new Set<string>(['']);
const fileTreeLoadingPaths = new Set<string>();
let directoryLoadCleanup: (() => void) | null = null;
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

export function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let value = size / 1024;
	let index = 0;
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024;
		index += 1;
	}
	return `${value < 10 ? value.toFixed(1) : value.toFixed(0)} ${units[index]}`;
}

export function fileIcon(entry: FileEntry): string {
	if (entry.type === 'directory') return 'folder';
	if (entry.contentType?.startsWith('image/')) return 'image';
	if (entry.contentType?.startsWith('video/')) return 'film';
	if (entry.contentType?.startsWith('audio/')) return 'music';
	return 'file';
}

export function breadcrumbMarkup(path: string): string {
	const parts = path ? path.split('/') : [];
	let built = '';
	const crumbs = [
		`<button type="button" class="crumb ${parts.length ? '' : 'current'}" data-path=""${parts.length ? '' : ' aria-current="page"'}>${locale === 'zh' ? '我的文件' : 'My files'}</button>`,
	];
	parts.forEach((part, index) => {
		built = built ? `${built}/${part}` : part;
		crumbs.push('<span class="crumb-separator" aria-hidden="true">/</span>');
		crumbs.push(
			`<button type="button" class="crumb ${index === parts.length - 1 ? 'current' : ''}" data-path="${html(built)}"${index === parts.length - 1 ? ' aria-current="page"' : ''}>${html(part)}</button>`,
		);
	});
	return crumbs.join('');
}

function fileToolsMarkup(className?: string): string {
	const uploadLabel = locale === 'zh' ? '上传' : 'Upload';
	const mkdirLabel = locale === 'zh' ? '新建文件夹' : 'New folder';
	const syncLabel = locale === 'zh' ? '同步文件' : 'Sync files';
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
		return `<div class="file-tree-node note-tree-node note-folder-card ${path === currentPath ? 'active' : ''} ${expanded ? 'expanded' : ''}" style="--tree-depth:${depth}"><button type="button" class="collection-tree-row" data-file-tree-path="${html(path)}">${treeLeadingMarkup(path === '' ? 'database' : expanded ? 'folder-open' : 'folder', expanded, loading)}<span>${html(name)}</span></button>${expanded && children.length ? `<div class="notes-tree-children">${children.map((child) => renderFolder(child.path, child.name, depth + 1)).join('')}</div>` : ''}</div>`;
	};
	return workspaceSidebarMarkup({
		label: locale === 'zh' ? '存储库结构' : 'Storage structure',
		tools: fileToolsMarkup(),
		body: renderFolder('', locale === 'zh' ? '我的文件' : 'My files', 0),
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
			leading.innerHTML = '<i class="note-tree-loader" data-lucide="loader-circle"></i>';
			row.classList.add('loading');
			refreshIcons();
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

export function normalizeCachedFileListing(value: unknown, expectedPath: string): FileListing | null {
	if (!isRecord(value) || value.path !== expectedPath || !Array.isArray(value.entries)) return null;
	if (value.entries.length > 5_000) return null;
	const entries: FileEntry[] = [];
	for (const item of value.entries) {
		if (
			!isRecord(item) ||
			typeof item.name !== 'string' ||
			!item.name ||
			item.name.length > 1_024 ||
			typeof item.path !== 'string' ||
			!item.path ||
			item.path.length > 4_096 ||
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

function rememberFileListing(listing: FileListing): void {
	fileCache.delete(listing.path);
	fileCache.set(listing.path, listing);
	while (fileCache.size > MAX_FILE_CACHE_ENTRIES) {
		const oldestPath = fileCache.keys().next().value as string | undefined;
		if (oldestPath === undefined) break;
		fileCache.delete(oldestPath);
		validatedFilePaths.delete(oldestPath);
		fileValidatedAt.delete(oldestPath);
		tryRemoveLocalStorage(fileCacheKey(oldestPath));
		tryRemoveLocalStorage(`${fileCacheKey(oldestPath)}_time`);
	}
}

export function cachedFiles(path: string): FileListing | null {
	const cached = fileCache.get(path);
	if (cached) {
		rememberFileListing(cached);
		return cached;
	}
	try {
		const cacheKey = fileCacheKey(path);
		const stored = tryGetLocalStorage(cacheKey);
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
	rememberFileListing(listing);
	fileValidatedAt.set(listing.path, Date.now());
	trySetLocalStorage(fileCacheKey(listing.path), JSON.stringify(listing));
	trySetLocalStorage(`${fileCacheKey(listing.path)}_time`, String(Date.now()));
}

export async function openFilePreview(entry: FileEntry): Promise<void> {
	if (!canPreview(entry)) {
		await api.download(entry.path);
		return;
	}
	const dialog = createModalDialog('large', 'file-preview-dialog');
	const closeLabel = locale === 'zh' ? '关闭' : 'Close';
	dialog.setAttribute('aria-label', entry.name);
	dialog.innerHTML = `<div class="file-preview-shell"><header class="file-preview-head"><strong>${html(entry.name)}</strong><span class="muted">${formatBytes(entry.size)}</span><span class="toolbar-spacer"></span>${iconButtonMarkup({ icon: 'x', label: closeLabel, attributes: { 'data-preview-close': true } })}</header><div class="file-preview-body"><div class="loading-state">${loadingMarkup()}</div></div></div>`;
	const body = dialog.querySelector<HTMLElement>('.file-preview-body')!;
	let objectUrl: string | null = null;
	let dirty = false;
	const requestClose = async () => {
		if (
			dirty &&
			!(await confirmAction(
				locale === 'zh' ? '放弃未保存的修改？' : 'Discard unsaved changes?',
				locale === 'zh' ? '关闭后，这些修改将无法恢复。' : 'These changes cannot be recovered after closing.',
				locale === 'zh' ? '放弃修改' : 'Discard changes',
			))
		)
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
			window.removeEventListener('beforeunload', beforeUnload);
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		},
	});
	refreshIcons();
	try {
		const blob = await api.previewFile(entry.path, entry.etag, previewLimit(entry));
		const type = previewContentType(entry);
		const ext = fileExtension(entry.path);
		if (ext === 'txt' || ext === 'json') {
			let value = await blob.text();
			if (ext === 'json') {
				try {
					value = JSON.stringify(JSON.parse(value), null, 2);
				} catch {
					/* Keep invalid JSON editable. */
				}
			}
			body.innerHTML = `<div class="file-text-editor"><textarea class="file-text-source" spellcheck="false" aria-label="${html(entry.name)}">${html(value)}</textarea><div class="file-preview-actions"><span class="muted" data-file-save-status></span>${buttonMarkup({ label: locale === 'zh' ? '手动保存' : 'Save manually', icon: 'save', tone: 'primary', attributes: { 'data-file-save': true } })}</div></div>`;
			const source = body.querySelector<HTMLTextAreaElement>('.file-text-source')!;
			let savedValue = source.value;
			source.addEventListener('input', () => {
				dirty = source.value !== savedValue;
			});
			body.querySelector('[data-file-save]')?.addEventListener('click', async () => {
				const button = body.querySelector<HTMLButtonElement>('[data-file-save]')!;
				const status = body.querySelector<HTMLElement>('[data-file-save-status]')!;
				button.disabled = true;
				status.textContent = locale === 'zh' ? '保存中…' : 'Saving…';
				try {
					await api.saveTextFile(
						entry.path,
						body.querySelector<HTMLTextAreaElement>('.file-text-source')!.value,
						type,
						entry.etag,
					);
					status.textContent = locale === 'zh' ? '已保存' : 'Saved';
					entry.etag = (await api.fileInfo(entry.path)).etag;
					savedValue = source.value;
					dirty = false;
				} catch (error) {
					status.textContent = errorMessage(error);
				} finally {
					button.disabled = false;
				}
			});
		} else if (ext === 'md' || type === 'text/markdown') {
			const value = await blob.text();
			const { renderMarkdown } = await import('../editor/markdownRenderer');
			body.innerHTML = `<article class="file-markdown-preview">${renderMarkdown(value)}</article><div class="file-preview-actions">${buttonMarkup({ label: locale === 'zh' ? '迁移到便签' : 'Move to notes', icon: 'file-down', tone: 'primary', attributes: { 'data-migrate-md': true } })}</div>`;
			body.querySelector('[data-migrate-md]')?.addEventListener('click', async () => {
				if (
					!(await confirmAction(
						locale === 'zh' ? '迁移 Markdown 文件？' : 'Move Markdown file?',
						locale === 'zh'
							? '迁移成功后将删除文件空间中的原文件。'
							: 'The original file will be deleted after import.',
						locale === 'zh' ? '迁移' : 'Move',
					))
				)
					return;
				const migrationKey = `r2_markdown_migration_${encodeURIComponent(entry.path)}_${encodeURIComponent(entry.etag)}`;
				try {
					let migration: { noteId: string; created: boolean };
					try {
						const stored = JSON.parse(tryGetLocalStorage(migrationKey) ?? 'null') as typeof migration | null;
						migration =
							stored && isUuid(stored.noteId) && typeof stored.created === 'boolean'
								? stored
								: { noteId: crypto.randomUUID(), created: false };
					} catch {
						migration = { noteId: crypto.randomUUID(), created: false };
					}
					trySetLocalStorage(migrationKey, JSON.stringify(migration));
					if (!migration.created) {
						try {
							await api.createNote(
								entry.name.replace(/\.md$/i, '') || 'Untitled note',
								value,
								undefined,
								migration.noteId,
							);
						} catch (error) {
							// A retry after a lost response can report that the deterministic note id already exists.
							if (!(error instanceof ApiError && error.status === 409)) throw error;
						}
						migration.created = true;
						trySetLocalStorage(migrationKey, JSON.stringify(migration));
					}
					try {
						await api.deleteFile(entry.path);
					} catch (error) {
						toast(
							locale === 'zh'
								? `便签已创建，但原文件删除失败；再次迁移只会重试删除。${errorMessage(error)}`
								: `The note was created, but deleting the source failed. Retrying will only retry deletion. ${errorMessage(error)}`,
						);
						return;
					}
					tryRemoveLocalStorage(migrationKey);
					await api.clearFilePreview(entry.path);
					dialog.close();
					toast(locale === 'zh' ? '已迁移到便签' : 'Moved to notes');
					navigate('/notes');
				} catch (error) {
					toast(errorMessage(error));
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
			body.innerHTML = `<iframe class="file-pdf-preview" src="${objectUrl}" title="${html(entry.name)}"></iframe>`;
		} else {
			body.innerHTML = `${emptyStateMarkup(
				locale === 'zh'
					? '此文件类型暂不支持内嵌预览，请下载查看。'
					: 'This file type cannot be previewed inline. Download it to view.',
				{ icon: 'file', className: 'empty-state--fill' },
			)}<div class="file-preview-actions">${buttonMarkup({ label: locale === 'zh' ? '下载文件' : 'Download file', icon: 'download', tone: 'primary', attributes: { 'data-preview-download': true } })}</div>`;
			body.querySelector('[data-preview-download]')?.addEventListener('click', () => {
				void api.download(entry.path).catch((error) => toast(errorMessage(error)));
			});
		}
		refreshIcons();
	} catch (error) {
		body.innerHTML = errorBannerMarkup(errorMessage(error));
	}
}

export function uploadStatusMarkup(upload: FileUploadProgress | null = activeUpload): string {
	if (!upload) return '';
	const total = upload.progress.reduce((sum, value) => sum + value, 0) / Math.max(1, upload.progress.length);
	const progress = Math.round(total * 100);
	const destination = upload.targetPath || (locale === 'zh' ? '我的文件' : 'My files');
	const progressLabel = locale === 'zh' ? `文件上传进度 ${progress}%` : `File upload progress ${progress}%`;
	return `<div class="file-upload-progress" role="status" aria-live="polite"><div><strong>${locale === 'zh' ? '正在上传' : 'Uploading'} ${upload.finished}/${upload.names.length}</strong><span>${locale === 'zh' ? '目标' : 'To'} · ${html(destination)}</span></div><div class="progress-wrap" role="progressbar" aria-label="${progressLabel}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><div class="progress-bar" style="width:${progress}%"></div></div></div>`;
}

function paintUploadStatus(): void {
	const status = document.querySelector<HTMLElement>('#upload-status');
	if (status) status.innerHTML = uploadStatusMarkup();
}

export function paintFiles(listing: FileListing): void {
	const content = document.querySelector<HTMLDivElement>('#page-content');
	if (!content || pageFromPath() !== 'files' || listing.path !== currentPath) return;
	const rows = listing.entries
		.map((entry) => {
			const items = [
				entry.type === 'file'
					? menuItemMarkup({
							icon: 'download',
							label: locale === 'zh' ? '下载' : 'Download',
							attributes: { 'data-download': entry.path },
						})
					: '',
				menuItemMarkup({
					icon: 'pencil',
					label: locale === 'zh' ? '重命名' : 'Rename',
					attributes: { 'data-rename': entry.path },
				}),
				menuItemMarkup({
					icon: 'trash-2',
					label: t('delete'),
					className: 'danger',
					attributes: { 'data-delete': entry.path },
				}),
			].join('');
			return `<article class="file-card">
				<button type="button" class="file-card-open" data-open="${html(entry.path)}" data-type="${entry.type}"><span class="file-card-icon"><i data-lucide="${fileIcon(entry)}" aria-hidden="true"></i></span><span class="file-card-copy"><strong>${html(entry.name)}</strong><small>${entry.type === 'file' ? formatBytes(entry.size) : locale === 'zh' ? '文件夹' : 'Folder'} · ${new Date(entry.modifiedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' })}</small></span></button>
				${actionMenuMarkup({
					label: locale === 'zh' ? '更多操作' : 'More actions',
					items,
					className: 'file-card-actions',
				})}
			</article>`;
		})
		.join('');
	const mobileTools = fileToolsMarkup('page-context-tools mobile-only-tools');
	content.innerHTML = `<div class="file-layout"><div class="toolbar workspace-top-row"><nav class="breadcrumbs" aria-label="${locale === 'zh' ? '文件路径' : 'File path'}">${breadcrumbMarkup(listing.path)}</nav>
			${mobileTools}
			<input type="file" id="file-input" hidden multiple>
		</div><div id="upload-status">${uploadStatusMarkup()}</div>
		<div class="file-browser-body">${rows ? `<div class="file-grid">${rows}</div>` : emptyStateMarkup(locale === 'zh' ? '此文件夹为空' : 'This folder is empty', { icon: 'folder-open', className: 'empty-state--fill file-empty' })}</div></div>`;
	const context = sidebarContext();
	if (context) context.innerHTML = fileSidebarMarkup();
	refreshIcons();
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
	content.querySelectorAll<HTMLElement>('[data-open]').forEach((item) =>
		item.addEventListener('click', async () => {
			if (item.dataset.type === 'directory') {
				openFileDirectory(item.dataset.open!);
			} else {
				const entry = listing.entries.find((candidate) => candidate.path === item.dataset.open);
				if (entry) await openFilePreview(entry);
			}
		}),
	);
	content
		.querySelectorAll<HTMLElement>('[data-download]')
		.forEach((item) =>
			item.addEventListener('click', () =>
				api.download(item.dataset.download!).catch((error) => toast(errorMessage(error))),
			),
		);
	content.querySelectorAll<HTMLElement>('[data-rename]').forEach((item) =>
		item.addEventListener('click', async () => {
			const source = item.dataset.rename!;
			const name = await openTextDialog(
				locale === 'zh' ? '重命名' : 'Rename',
				locale === 'zh' ? '名称' : 'Name',
				source.split('/').at(-1),
			);
			if (!name || name.includes('/')) return;
			const parent = source.split('/').slice(0, -1).join('/');
			try {
				await api.move(source, parent ? `${parent}/${name}` : name);
				await api.clearFilePreview(source);
				toast(locale === 'zh' ? '已重命名' : 'Renamed');
				await renderFiles(true);
			} catch (error) {
				toast(errorMessage(error));
			}
		}),
	);
	content.querySelectorAll<HTMLElement>('[data-delete]').forEach((item) =>
		item.addEventListener('click', async () => {
			const path = item.dataset.delete!;
			if (
				!(await confirmAction(
					locale === 'zh' ? '删除此项目？' : 'Delete item?',
					locale === 'zh'
						? `${path.split('/').at(-1)} 将被永久删除。`
						: `${path.split('/').at(-1)} will be permanently deleted.`,
					t('delete'),
				))
			)
				return;
			try {
				await api.deleteFile(path);
				await api.clearFilePreview(path);
				toast(locale === 'zh' ? '已删除' : 'Deleted');
				await renderFiles(true);
			} catch (error) {
				toast(errorMessage(error));
			}
		}),
	);
	const roots = [content, context].filter((node): node is HTMLElement => Boolean(node));
	const bindAll = (selector: string, handler: (event: Event) => void) => {
		for (const root of roots) {
			root.querySelectorAll(selector).forEach((node) => node.addEventListener('click', handler));
		}
	};
	bindAll('[data-files-mkdir]', async () => {
		const name = await openTextDialog(
			locale === 'zh' ? '新建文件夹' : 'New folder',
			locale === 'zh' ? '文件夹名称' : 'Folder name',
		);
		if (!name || name.includes('/')) return;
		try {
			await api.mkdir(currentPath ? `${currentPath}/${name}` : name);
			await renderFiles(true);
		} catch (error) {
			toast(errorMessage(error));
		}
	});
	bindAll('[data-files-upload]', () => {
		if (activeUpload) {
			toast(locale === 'zh' ? '请等待当前上传任务完成' : 'Wait for the current upload to finish');
			return;
		}
		content.querySelector<HTMLInputElement>('#file-input')?.click();
	});
	content.querySelector<HTMLInputElement>('#file-input')?.addEventListener('change', async (event) => {
		const input = event.target as HTMLInputElement;
		const files = [...(input.files ?? [])];
		input.value = '';
		if (!files.length) return;
		const targetPath = currentPath;
		activeUpload = {
			targetPath,
			names: files.map((file) => file.name),
			progress: files.map(() => 0),
			finished: 0,
			errors: [],
		};
		paintUploadStatus();
		await mapConcurrent(files, 3, async (file, index) => {
			const path = targetPath ? `${targetPath}/${file.name}` : file.name;
			try {
				await api.upload(path, file, (value) => {
					if (!activeUpload || activeUpload.targetPath !== targetPath) return;
					activeUpload.progress[index] = value;
					paintUploadStatus();
				});
			} catch (error) {
				activeUpload?.errors.push(`${file.name}: ${errorMessage(error)}`);
			} finally {
				if (activeUpload && activeUpload.targetPath === targetPath) {
					activeUpload.progress[index] = 1;
					activeUpload.finished += 1;
					paintUploadStatus();
				}
			}
		});
		const errors = activeUpload?.errors ?? [];
		activeUpload = null;
		paintUploadStatus();
		if (errors.length)
			toast(
				locale === 'zh'
					? `${files.length - errors.length} 个文件上传成功，${errors.length} 个失败：${errors[0]}`
					: `${files.length - errors.length} files uploaded; ${errors.length} failed: ${errors[0]}`,
			);
		else toast(locale === 'zh' ? `已上传 ${files.length} 个文件` : `Uploaded ${files.length} files`);
		validatedFilePaths.delete(targetPath);
		fileValidatedAt.delete(targetPath);
		if (pageFromPath() === 'files') await renderFiles(true);
	});
	bindAll('[data-files-refresh]', () => {
		const buttons = roots.flatMap((root) => [...root.querySelectorAll<HTMLButtonElement>('[data-files-refresh]')]);
		void withControlsBusy(buttons, () => renderFiles(true));
	});
}

export async function renderFiles(forceSync = false): Promise<void> {
	if (pageFromPath() !== 'files') return;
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
	const validatedAt = fileValidatedAt.get(currentPath) ?? 0;
	if (!forceSync && validatedFilePaths.has(currentPath) && Date.now() - validatedAt < FILE_REVALIDATE_AFTER_MS) {
		finishDirectoryLoading();
		return;
	}
	const requestedPath = currentPath;
	validatedFilePaths.add(requestedPath);
	try {
		const listing = await api.listFiles(requestedPath);
		cacheFiles(listing);
		validatedFilePaths.add(requestedPath);
		finishDirectoryLoading();
		paintFiles(listing);
	} catch (error) {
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
