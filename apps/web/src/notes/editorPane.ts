import { isRecord, isUuid, type Note, type NotePage } from '@r2-webdav/shared-types';
import { html, refreshIcons, toast, errorMessage } from '../shell';
import { locale, t } from '../i18n';
import {
	actionMenuMarkup,
	assistantActionButtonMarkup,
	controlButtonMarkup,
	iconButtonMarkup,
	iconMarkup,
	menuItemMarkup,
	openFolderDialog,
	showTreePathHighlight,
	textareaMarkup,
} from '../ui/helpers';
import { onDisconnect } from '../ui/lifecycle';
import { registerSessionDataReset } from '../sessionLifecycle';
import { flushNoteCommit, noteCommitStates } from './commits';
import { ensureFolderNotesLoaded, fetchNoteForNavigation, optimisticallyUpdateNote } from './scope';
import type { NoteChanges } from './outbox';
import { noteFolderPath } from './folderTree';
import { currentSelectedNoteId, deleteNote, paintNotes, replaceNotesSidebar } from './controller';
import { mountNoteOutline, type NoteOutlineHandle } from './outline';
import { loadActiveNoteLinkIndex, resolveWikiNote } from './links';
import { noteSaveCopy, paintNoteSaveStatus } from './status';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import {
	noteExpandedFolders,
	noteFolders,
	notesData,
	mobileNoteDialogOpen,
	setFlushMobileNote,
	setMobileNoteId,
	setSelectedNoteFolderId,
} from './store';

let pendingWikiHeading: { noteId: string; heading: string } | null = null;

export function notePathMarkup(note: Note): string {
	const title = note.title.trim() || (locale === 'zh' ? '无标题便签' : 'Untitled note');
	const crumbs: string[] = [];
	for (const folder of noteFolderPath(noteFolders, note.folderId)) {
		if (crumbs.length) crumbs.push('<span class="note-path-separator" aria-hidden="true">/</span>');
		crumbs.push(
			controlButtonMarkup({
				content: html(folder.name),
				className: 'note-path-item',
				title: folder.name,
				attributes: { 'data-note-path-folder': folder.id },
			}),
		);
	}
	if (crumbs.length) crumbs.push('<span class="note-path-separator" aria-hidden="true">/</span>');
	crumbs.push(`<span class="note-path-item current" data-note-path-title title="${html(title)}">${html(title)}</span>`);
	return `<nav class="collection-path note-location note-head-path note-path" data-note-path-id="${html(note.id)}" aria-label="${locale === 'zh' ? '当前便签路径' : 'Current note path'}">${crumbs.join('')}</nav>`;
}

export function revealNoteFolderInTree(folderId: string | null): void {
	if (folderId) {
		for (const folder of noteFolderPath(noteFolders, folderId)) noteExpandedFolders.add(folder.id);
		setSelectedNoteFolderId(folderId);
	} else {
		setSelectedNoteFolderId(null);
	}
	const selectedId = currentSelectedNoteId();
	if (notesData) replaceNotesSidebar(notesData, selectedId);
	const highlightFolder = () =>
		requestAnimationFrame(() => {
			const tree = document.querySelector<HTMLElement>('[data-notes-tree]');
			if (!tree) return;
			const target = folderId
				? tree.querySelector<HTMLElement>(`[data-note-folder-drop="${CSS.escape(folderId)}"]`)
				: tree.querySelector<HTMLElement>(
						'.notes-tree-root-pinned, .notes-tree-root-unpinned, [data-note-folder-drop="root"]',
					);
			const row = target?.matches('.collection-tree-row')
				? target
				: target?.querySelector<HTMLElement>(':scope > .collection-tree-row');
			showTreePathHighlight(row);
		});
	if (folderId) void ensureFolderNotesLoaded(folderId).then(highlightFolder);
	else highlightFolder();
}

export type NoteFont = 'sans' | 'serif';
export type NoteEditingMode = 'live' | 'source';
export type NoteViewPreferences = {
	fullWidth: boolean;
	font: NoteFont;
	editingMode: NoteEditingMode;
	lineNumbers: boolean;
};
export const NOTE_VIEW_PREFERENCES_KEY = 'r2_note_view_preferences';
export const MAX_NOTE_VIEW_PREFERENCES_CHARACTERS = 32 * 1024;
const MAX_NOTE_VIEW_PREFERENCES = 100;
const DEFAULT_NOTE_VIEW_PREFERENCES: NoteViewPreferences = {
	fullWidth: false,
	font: 'sans',
	editingMode: 'live',
	lineNumbers: false,
};
let noteViewPreferencesCache: Map<string, NoteViewPreferences> | null = null;

function loadNoteViewPreferences(): Map<string, NoteViewPreferences> {
	if (noteViewPreferencesCache) return noteViewPreferencesCache;
	const preferences = new Map<string, NoteViewPreferences>();
	try {
		const raw = tryGetLocalStorage(NOTE_VIEW_PREFERENCES_KEY);
		if (raw === null) return (noteViewPreferencesCache = preferences);
		if (raw.length > MAX_NOTE_VIEW_PREFERENCES_CHARACTERS) throw new Error('Preference cache is too large');
		const stored = JSON.parse(raw) as unknown;
		if (!isRecord(stored)) throw new Error('Invalid preference cache');
		const entries = Object.entries(stored);
		if (entries.length > MAX_NOTE_VIEW_PREFERENCES) throw new Error('Too many note preferences');
		for (const [noteId, value] of entries) {
			if (!isUuid(noteId) || !isRecord(value)) throw new Error('Invalid note preference');
			if (value.fullWidth !== undefined && typeof value.fullWidth !== 'boolean')
				throw new Error('Invalid note width preference');
			if (value.font !== undefined && value.font !== 'sans' && value.font !== 'serif')
				throw new Error('Invalid note font preference');
			if (value.editingMode !== undefined && value.editingMode !== 'live' && value.editingMode !== 'source')
				throw new Error('Invalid note editing mode preference');
			if (value.lineNumbers !== undefined && typeof value.lineNumbers !== 'boolean')
				throw new Error('Invalid line number preference');
			preferences.set(noteId, {
				fullWidth: value.fullWidth === true,
				font: value.font === 'serif' ? 'serif' : 'sans',
				editingMode: value.editingMode === 'source' ? 'source' : 'live',
				lineNumbers: value.lineNumbers === true,
			});
		}
	} catch {
		tryRemoveLocalStorage(NOTE_VIEW_PREFERENCES_KEY);
	}
	return (noteViewPreferencesCache = preferences);
}

function persistNoteViewPreferences(): void {
	const preferences = loadNoteViewPreferences();
	const serialized = JSON.stringify(Object.fromEntries(preferences));
	if (serialized.length <= MAX_NOTE_VIEW_PREFERENCES_CHARACTERS)
		trySetLocalStorage(NOTE_VIEW_PREFERENCES_KEY, serialized);
	else {
		preferences.clear();
		tryRemoveLocalStorage(NOTE_VIEW_PREFERENCES_KEY);
	}
}

export function resetNoteViewPreferencesCache(): void {
	noteViewPreferencesCache = null;
}

registerSessionDataReset(() => {
	resetNoteViewPreferencesCache();
	pendingWikiHeading = null;
});
if (typeof window !== 'undefined') {
	window.addEventListener('storage', (event) => {
		if (event.key === NOTE_VIEW_PREFERENCES_KEY) resetNoteViewPreferencesCache();
	});
}

export function noteViewPreferences(noteId: string): NoteViewPreferences {
	return { ...(loadNoteViewPreferences().get(noteId) ?? DEFAULT_NOTE_VIEW_PREFERENCES) };
}

export function saveNoteViewPreferences(noteId: string, changes: Partial<NoteViewPreferences>): NoteViewPreferences {
	if (!isUuid(noteId)) return { ...DEFAULT_NOTE_VIEW_PREFERENCES };
	const next = { ...noteViewPreferences(noteId), ...changes };
	const preferences = loadNoteViewPreferences();
	preferences.delete(noteId);
	preferences.set(noteId, next);
	while (preferences.size > MAX_NOTE_VIEW_PREFERENCES) preferences.delete(preferences.keys().next().value!);
	persistNoteViewPreferences();
	return next;
}

export function deleteNoteViewPreferences(noteId: string): void {
	if (!loadNoteViewPreferences().delete(noteId)) return;
	persistNoteViewPreferences();
}

export function applyNoteViewPreferences(noteId: string, preferences: NoteViewPreferences): void {
	document.querySelectorAll<HTMLElement>(`[data-note-editor-id="${CSS.escape(noteId)}"]`).forEach((editor) => {
		editor.classList.toggle('note-width-full', preferences.fullWidth);
		editor.classList.toggle('note-font-serif', preferences.font === 'serif');
		editor.classList.toggle('note-line-numbers', preferences.lineNumbers);
		editor.classList.toggle('note-source-mode', preferences.editingMode === 'source');
		editor
			.querySelector<HTMLElement>('[data-note-source]')
			?.dispatchEvent(new CustomEvent<NoteViewPreferences>('truespace:note-view-preferences', { detail: preferences }));
		const display = editor.querySelector<HTMLElement>('[data-note-title-display]');
		if (display) fitNoteTitleDisplay(display);
	});
	document.querySelectorAll<HTMLElement>(`[data-note-toolbar-id="${CSS.escape(noteId)}"]`).forEach((toolbar) => {
		const widthButton = toolbar.querySelector<HTMLButtonElement>('[data-note-full-width]');
		if (widthButton) {
			widthButton.setAttribute('aria-checked', String(preferences.fullWidth));
			widthButton.classList.toggle('selected', preferences.fullWidth);
		}
		toolbar.querySelectorAll<HTMLElement>('[data-note-font]').forEach((button) => {
			const selected = button.dataset.noteFont === preferences.font;
			button.classList.toggle('selected', selected);
			button.setAttribute('aria-checked', String(selected));
		});
		const modeButton = toolbar.querySelector<HTMLElement>('[data-note-editing-mode]');
		if (modeButton) {
			const sourceMode = preferences.editingMode === 'source';
			const label = sourceMode
				? locale === 'zh'
					? '切换到实时预览'
					: 'Switch to Live Preview'
				: locale === 'zh'
					? '切换到源码模式'
					: 'Switch to source mode';
			modeButton.setAttribute('aria-label', label);
			modeButton.setAttribute('title', label);
			modeButton.setAttribute('aria-pressed', String(sourceMode));
			modeButton.dataset.mode = preferences.editingMode;
		}
		const lineNumbersButton = toolbar.querySelector<HTMLElement>('[data-note-line-numbers]');
		if (lineNumbersButton) {
			lineNumbersButton.setAttribute('aria-checked', String(preferences.lineNumbers));
			lineNumbersButton.classList.toggle('selected', preferences.lineNumbers);
		}
	});
}

export function noteActionControlsMarkup(selected: Note, includeRefresh = false, mobile = false): string {
	const saveState = noteCommitStates.get(selected.id)?.status ?? 'synced';
	const preferences = noteViewPreferences(selected.id);
	const exportLabel = locale === 'zh' ? '导出 Markdown' : 'Export Markdown';
	const moveLabel = locale === 'zh' ? '移动到' : 'Move to';
	const moreLabel = locale === 'zh' ? '更多操作' : 'More actions';
	const aiLabel = locale === 'zh' ? '询问 AI' : 'Ask AI';
	const refreshLabel = locale === 'zh' ? '同步便签' : 'Sync notes';
	const findLabel = locale === 'zh' ? '查找正文' : 'Find in content';
	const fontLabel = locale === 'zh' ? '字型' : 'Font';
	const serifLabel = locale === 'zh' ? '衬线' : 'Serif';
	const sansLabel = locale === 'zh' ? '非衬线' : 'Sans serif';
	const fullWidthLabel = locale === 'zh' ? '全宽' : 'Full width';
	const lineNumbersLabel = locale === 'zh' ? '显示行号' : 'Show line numbers';
	const editingModeLabel =
		preferences.editingMode === 'source'
			? locale === 'zh'
				? '切换到实时预览'
				: 'Switch to Live Preview'
			: locale === 'zh'
				? '切换到源码模式'
				: 'Switch to source mode';
	const pinLabel = selected.pinned ? t('unpin') : t('pin');
	const lastModifiedMarkup = `<time class="note-last-modified" data-note-last-modified datetime="${html(selected.updatedAt)}">${new Date(selected.updatedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en')}</time>`;
	const fontChoice = (font: 'sans' | 'serif', label: string) =>
		controlButtonMarkup({
			content: `<span class="note-font-preview note-font-preview-${font}">Aa</span><span class="note-font-choice-label">${label}</span>`,
			className: 'note-font-choice',
			title: label,
			label,
			attributes: {
				'data-note-font': font,
				role: 'menuitemradio',
				'aria-checked': preferences.font === font,
			},
		});
	const menuItems = `${mobile ? `<div class="mobile-note-meta">${lastModifiedMarkup}</div>` : ''}
		<div class="note-font-card" role="group" aria-label="${fontLabel}">
			${fontChoice('sans', sansLabel)}
			${fontChoice('serif', serifLabel)}
		</div>
		${menuItemMarkup({ icon: selected.pinned ? 'pin-off' : 'pin', label: pinLabel, attributes: { 'data-note-pin-menu': true } })}
		${mobile ? menuItemMarkup({ icon: 'file-down', label: exportLabel, className: 'mobile-note-export', attributes: { 'data-note-export': true } }) : ''}
		${menuItemMarkup({
			icon: 'maximize-2',
			label: fullWidthLabel,
			className: 'desktop-only-action',
			trailingIcon: 'check',
			trailingIconClassName: 'note-menu-check',
			attributes: { 'data-note-full-width': true, role: 'menuitemcheckbox', 'aria-checked': preferences.fullWidth },
		})}
		${menuItemMarkup({
			icon: 'list-ordered',
			label: lineNumbersLabel,
			trailingIcon: 'check',
			trailingIconClassName: 'note-menu-check',
			attributes: {
				'data-note-line-numbers': true,
				role: 'menuitemcheckbox',
				'aria-checked': preferences.lineNumbers,
			},
		})}
		${menuItemMarkup({ icon: 'folder-input', label: moveLabel, attributes: { 'data-note-move': true } })}
		${menuItemMarkup({
			icon: 'archive',
			label: selected.archived ? t('restore') : t('archive'),
			attributes: { 'data-note-archive': true },
		})}
		${menuItemMarkup({
			icon: 'trash-2',
			label: t('delete'),
			className: 'danger',
			attributes: { 'data-note-delete': true },
		})}`;
	const exportButton = mobile
		? ''
		: iconButtonMarkup({
				icon: 'file-down',
				label: exportLabel,
				className: 'row-action note-export-direct',
				attributes: { 'data-note-export': true },
			});
	const pinButton = iconButtonMarkup({
		icon: selected.pinned ? 'pin-off' : 'pin',
		label: pinLabel,
		className: 'row-action',
		attributes: { 'data-note-pin': true, 'aria-pressed': selected.pinned },
	});
	const findButton = iconButtonMarkup({
		icon: 'search',
		label: findLabel,
		className: 'row-action',
		attributes: {
			'data-note-find': true,
			'data-command-id': 'notes.find',
			'aria-expanded': false,
			'aria-haspopup': 'dialog',
		},
	});
	const editingModeButton = iconButtonMarkup({
		icon: 'code-xml',
		label: editingModeLabel,
		className: 'row-action note-editing-mode',
		attributes: {
			'data-note-editing-mode': true,
			'data-mode': preferences.editingMode,
			'aria-pressed': preferences.editingMode === 'source',
		},
	});
	const assistantButton = assistantActionButtonMarkup({
		label: aiLabel,
		attributes: { 'data-note-ai-chat': true, 'aria-expanded': false },
	});
	const moreMenu = actionMenuMarkup({
		label: moreLabel,
		items: menuItems,
		className: 'note-action-more',
		popoverClassName: 'note-more-popover',
	});
	const refreshButton = includeRefresh
		? iconButtonMarkup({
				icon: 'refresh-cw',
				label: refreshLabel,
				className: 'button icon-button note-refresh',
				attributes: { 'data-notes-refresh': true },
			})
		: '';
	return `<div class="note-actions" data-note-toolbar-id="${html(selected.id)}">
		<div class="note-actions-meta">
			<span class="note-save-status" data-note-save-status data-state="${saveState}" role="status" aria-label="${noteSaveCopy(saveState)}" title="${noteSaveCopy(saveState)}"></span>
			${mobile ? '' : lastModifiedMarkup}
		</div>
		<div class="note-actions-tools">
			${editingModeButton}${findButton}${exportButton}${pinButton}${assistantButton}${moreMenu}${refreshButton}
		</div>
	</div>`;
}

export function noteToolbarMarkup(selected: Note): string {
	return `<div class="notes-inner-toolbar desktop-only-toolbar workspace-top-row">${notePathMarkup(selected)}${noteActionControlsMarkup(selected, false, false)}</div>`;
}

export function noteEditorMarkup(selected: Note, mobile = false): string {
	const preferences = noteViewPreferences(selected.id);
	const titleDisplay = controlButtonMarkup({
		content: html(selected.title),
		className: 'note-title-display',
		title: selected.title,
		attributes: { 'data-note-title-display': true },
	});
	const titleEditor = textareaMarkup({
		value: selected.title,
		attributes: {
			'data-note-title': true,
			rows: 1,
			maxlength: 200,
			placeholder: locale === 'zh' ? '无标题便签' : 'Untitled note',
			'aria-label': locale === 'zh' ? '便签标题' : 'Note title',
		},
	});
	const formatButton = (format: string, marker: string, icon: string, label: string) =>
		controlButtonMarkup({
			content: iconMarkup(icon),
			title: label,
			label,
			attributes: { 'data-mobile-format': format, 'data-marker': marker },
		});
	const mobileAiButton = (action: string, label: string) =>
		controlButtonMarkup({
			content: `${iconMarkup('sparkles')}<span>${label}</span>`,
			attributes: { 'data-mobile-ai-action': action },
		});
	return `<section class="note-editor ${mobile ? 'note-editor-mobile' : 'note-editor-desktop'} ${preferences.fullWidth ? 'note-width-full' : ''} ${preferences.font === 'serif' ? 'note-font-serif' : ''} ${preferences.lineNumbers ? 'note-line-numbers' : ''} ${preferences.editingMode === 'source' ? 'note-source-mode' : ''}" data-note-editor-id="${html(selected.id)}">
		${!mobile ? noteToolbarMarkup(selected) : ''}
		<form data-note-form>
			${mobile ? `<div class="note-editor-head">${iconButtonMarkup({ icon: 'chevron-left', label: locale === 'zh' ? '返回' : 'Back', className: 'row-action note-mobile-back', attributes: { 'data-note-close': true } })}${notePathMarkup(selected)}${noteActionControlsMarkup(selected, false, true)}</div>` : ''}
			<div class="note-compose" data-note-compose><div class="note-document"><div class="note-source note-source-pending" data-note-source aria-label="${t('markdown')}" aria-busy="true"><div class="note-heading">${titleDisplay}${titleEditor}</div></div></div><aside class="note-outline" data-note-outline aria-label="${locale === 'zh' ? '章节位置' : 'Section positions'}"></aside></div>
			${
				mobile
					? `<div class="note-mobile-edit-tools" data-mobile-editor-tools aria-label="${locale === 'zh' ? '编辑工具' : 'Editing tools'}">
				${formatButton('bold', '**', 'bold', locale === 'zh' ? '粗体' : 'Bold')}
				${formatButton('italic', '*', 'italic', locale === 'zh' ? '斜体' : 'Italic')}
				${formatButton('code', '\u0060', 'code', locale === 'zh' ? '行内代码' : 'Inline code')}
				<span class="note-mobile-tool-divider"></span>
				${mobileAiButton('summarize', locale === 'zh' ? '总结' : 'Summarize')}
				${mobileAiButton('polish', locale === 'zh' ? '润色' : 'Polish')}
				${mobileAiButton('rewrite', locale === 'zh' ? '修改' : 'Edit')}
			</div>`
					: ''
			}
		</form>
	</section>`;
}

function resizeNoteTitle(control: HTMLTextAreaElement): void {
	control.style.height = '0px';
	control.style.height = `${control.scrollHeight}px`;
}

export function renderNoteEditorLoadFailure(
	source: HTMLElement,
	content: string,
	findButtons: Iterable<HTMLElement>,
	language: 'zh' | 'en',
): void {
	source.classList.remove('note-source-pending');
	source.removeAttribute('aria-busy');
	const failure = document.createElement('div');
	failure.className = 'note-editor-load-error';
	const message = document.createElement('p');
	message.setAttribute('role', 'alert');
	message.textContent =
		language === 'zh'
			? '正文编辑器加载失败。下方为只读内容，请刷新页面后重试。'
			: 'The note editor could not load. A read-only copy appears below; refresh the page to try again.';
	failure.append(message);
	if (content) {
		const preview = document.createElement('pre');
		preview.textContent = content;
		failure.append(preview);
	}
	source.append(failure);
	const findUnavailable = language === 'zh' ? '正文编辑器不可用' : 'Content editor unavailable';
	for (const button of findButtons) {
		if (button instanceof HTMLButtonElement) button.disabled = true;
		button.title = findUnavailable;
		button.setAttribute('aria-label', findUnavailable);
	}
}

/** Design line-height for titles; fitted box never shrinks below this. */
const TITLE_LINE_HEIGHT_RATIO = 1.18;
/** Sample covering Latin descenders/ascenders and CJK for ink fallbacks. */
const TITLE_FONT_EXTENT_SAMPLE = 'Hgypqj|Áy字';

let titleMetricsCanvas: HTMLCanvasElement | null = null;

function titleDesignLineBoxPx(style: CSSStyleDeclaration): number {
	const fontSize = Number.parseFloat(style.fontSize);
	return (Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 40) * TITLE_LINE_HEIGHT_RATIO;
}

/** Measure the font's vertical extent (not an arbitrary line-height multiple). */
function measureTitleFontBoxPx(style: CSSStyleDeclaration, text: string): number {
	const lineBox = titleDesignLineBoxPx(style);
	titleMetricsCanvas ??= document.createElement('canvas');
	const ctx = titleMetricsCanvas.getContext('2d');
	if (ctx) {
		ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
		const metrics = ctx.measureText(text.trim() || 'H');
		const fontAscent = metrics.fontBoundingBoxAscent;
		const fontDescent = metrics.fontBoundingBoxDescent;
		if (Number.isFinite(fontAscent) && Number.isFinite(fontDescent)) {
			return Math.max(lineBox, fontAscent + fontDescent);
		}
		const ink = ctx.measureText(`${text.trim() || 'H'}${TITLE_FONT_EXTENT_SAMPLE}`);
		const ascent = ink.actualBoundingBoxAscent;
		const descent = ink.actualBoundingBoxDescent;
		if (Number.isFinite(ascent) && Number.isFinite(descent)) {
			return Math.max(lineBox, ascent + descent);
		}
	}

	// DOM fallback when canvas metrics are unavailable.
	const probe = document.createElement('span');
	probe.textContent = `${text.trim() || 'H'}${TITLE_FONT_EXTENT_SAMPLE}`;
	probe.style.cssText = [
		'position:absolute',
		'left:-99999px',
		'top:0',
		'visibility:hidden',
		'pointer-events:none',
		'white-space:nowrap',
		'display:inline-block',
		`font-family:${style.fontFamily}`,
		`font-size:${style.fontSize}`,
		`font-weight:${style.fontWeight}`,
		`font-style:${style.fontStyle}`,
		`letter-spacing:${style.letterSpacing}`,
		'line-height:1',
		'padding:0',
		'margin:0',
		'border:0',
	].join(';');
	document.body.append(probe);
	const height = probe.getBoundingClientRect().height;
	probe.remove();
	return Math.max(lineBox, height);
}

/** Fit non-edit title height to real font bounds so descenders are not clipped. */
function fitNoteTitleDisplay(display: HTMLElement): void {
	if (!display.isConnected) return;
	const style = getComputedStyle(display);
	const box = Math.ceil(measureTitleFontBoxPx(style, display.textContent ?? '') + 0.001);
	display.style.setProperty('--note-title-line-box', `${box}px`);
}

export function syncNoteTitle(note: Note, source?: HTMLTextAreaElement): void {
	document.querySelectorAll<HTMLElement>('[data-note-card-id]').forEach((card) => {
		if (card.dataset.noteCardId === note.id) {
			const title = card.querySelector<HTMLElement>('.note-card-label');
			if (title) title.textContent = note.title;
		}
	});
	document.querySelectorAll<HTMLElement>('[data-note-editor-id]').forEach((editor) => {
		if (editor.dataset.noteEditorId !== note.id) return;
		const display = editor.querySelector<HTMLElement>('[data-note-title-display]');
		if (display) {
			display.textContent = note.title;
			display.title = note.title;
			fitNoteTitleDisplay(display);
		}
		const input = editor.querySelector<HTMLTextAreaElement>('[data-note-title]');
		if (input && input !== source && input !== document.activeElement) {
			input.value = note.title;
			resizeNoteTitle(input);
		}
	});
	document
		.querySelectorAll<HTMLElement>(`.note-location[data-note-path-id="${CSS.escape(note.id)}"]`)
		.forEach((location) => {
			const locationTitle = location?.querySelector<HTMLElement>('[data-note-path-title]');
			const title = note.title.trim() || (locale === 'zh' ? '无标题便签' : 'Untitled note');
			if (locationTitle) {
				locationTitle.textContent = title;
				locationTitle.title = title;
			}
			if (location) {
				const path = noteFolderPath(noteFolders, note.folderId).map((item) => item.name);
				location.title = [...path, title].join(' / ');
			}
		});
}

export function syncNotePinControls(note: Note): void {
	document
		.querySelectorAll<HTMLButtonElement>(
			`[data-note-toolbar-id="${CSS.escape(note.id)}"] [data-note-pin], [data-note-toolbar-id="${CSS.escape(note.id)}"] [data-note-pin-menu]`,
		)
		.forEach((button) => {
			const label = note.pinned ? t('unpin') : t('pin');
			button.title = label;
			button.setAttribute('aria-label', label);
			if (button.hasAttribute('data-note-pin-menu')) {
				button.innerHTML = `<i data-lucide="${note.pinned ? 'pin-off' : 'pin'}"></i><span>${label}</span>`;
				return;
			}
			button.classList.toggle('active', note.pinned);
			button.setAttribute('aria-pressed', String(note.pinned));
			button.innerHTML = `<i data-lucide="${note.pinned ? 'pin-off' : 'pin'}"></i>`;
		});
	refreshIcons();
}

export function syncNoteMetadata(note: Note): void {
	syncNoteTitle(note);
	document.querySelectorAll<HTMLElement>(`.note-path[data-note-path-id="${CSS.escape(note.id)}"]`).forEach((path) => {
		if (path) {
			const wrapper = document.createElement('div');
			wrapper.innerHTML = notePathMarkup(note);
			const next = wrapper.firstElementChild;
			if (next instanceof HTMLElement) {
				path.replaceWith(next);
				bindNotePath(next, note);
			}
		}
	});
	document
		.querySelectorAll<HTMLTimeElement>(`[data-note-toolbar-id="${CSS.escape(note.id)}"] [data-note-last-modified]`)
		.forEach((time) => {
			time.dateTime = note.updatedAt;
			time.textContent = new Date(note.updatedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en');
		});
}

export function bindNotePath(root: HTMLElement, _note: Note): void {
	root.querySelectorAll<HTMLElement>('[data-note-path-folder]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.preventDefault();
			const value = button.dataset.notePathFolder ?? 'root';
			// Keep the open note; path clicks only navigate the tree.
			revealNoteFolderInTree(value === 'root' ? null : value);
		}),
	);
}

export function reorderVisibleNoteCards(data: NotePage): void {
	const order = new Map(data.items.map((note, index) => [note.id, index]));
	document
		.querySelectorAll<HTMLElement>('.notes-tree-root, .note-tree-node > .notes-tree-children')
		.forEach((parent) => {
			const cards = Array.from(parent.children).filter(
				(child): child is HTMLElement => child instanceof HTMLElement && child.matches('[data-note-card-id]'),
			);
			cards.sort(
				(left, right) =>
					(order.get(left.dataset.noteCardId ?? '') ?? Number.MAX_SAFE_INTEGER) -
					(order.get(right.dataset.noteCardId ?? '') ?? Number.MAX_SAFE_INTEGER),
			);
			cards.forEach((card) => parent.append(card));
		});
}

export function bindNoteEditor(
	root: HTMLElement,
	data: NotePage,
	selected: Note,
	mobile: boolean,
	actionRoot: ParentNode = root,
): void {
	const source = root.querySelector<HTMLElement>('[data-note-source]')!;
	let draftContent = selected.content.replaceAll('\r', '');
	const title = root.querySelector<HTMLTextAreaElement>('[data-note-title]')!;
	const titleDisplay = root.querySelector<HTMLButtonElement>('[data-note-title-display]')!;
	const heading = title.closest<HTMLElement>('.note-heading')!;
	const resizeTitle = () => resizeNoteTitle(title);
	const fitTitleDisplay = () => fitNoteTitleDisplay(titleDisplay);
	fitTitleDisplay();
	void document.fonts?.ready.then(() => {
		if (titleDisplay.isConnected) fitTitleDisplay();
	});
	const openTitleEditor = () => {
		heading.classList.add('is-editing');
		resizeTitle();
		requestAnimationFrame(() => {
			if (!title.isConnected) return;
			resizeTitle();
			title.focus();
			title.setSelectionRange(title.value.length, title.value.length);
		});
	};
	const actionHosts = mobile
		? [...root.querySelectorAll<HTMLElement>('[data-note-toolbar-id]')]
		: [...actionRoot.querySelectorAll<HTMLElement>('.notes-inner-toolbar [data-note-toolbar-id]')];
	const actionButtons = (selector: string): HTMLElement[] =>
		actionHosts.flatMap((host) => [...host.querySelectorAll<HTMLElement>(selector)]);
	let openContentSearch: (() => void) | undefined;
	let scrollToCurrentHeading: ((heading: string) => boolean) | undefined;
	let wikiLinkRequest = 0;
	let searchRequested = false;
	const requestContentSearch = () => {
		if (openContentSearch) openContentSearch();
		else searchRequested = true;
	};
	actionButtons('[data-note-find]').forEach((button) => button.addEventListener('click', requestContentSearch));
	root.addEventListener('truespace:open-wikilink', (event) => {
		const target = (event as CustomEvent<{ target?: unknown }>).detail?.target;
		if (typeof target !== 'string' || !target.trim()) return;
		event.stopPropagation();
		const request = ++wikiLinkRequest;
		void (async () => {
			const separator = target.indexOf('#');
			const headingTarget = separator < 0 ? '' : target.slice(separator + 1).trim();
			const known = [
				...new Map(
					[...(notesData?.items ?? []), ...(data.items ?? []), selected].map((note) => [note.id, note] as const),
				).values(),
			];
			let linked = resolveWikiNote(target, known, noteFolders);
			if (!linked) linked = resolveWikiNote(target, await loadActiveNoteLinkIndex(target), noteFolders);
			if (request !== wikiLinkRequest || !root.isConnected) return;
			if (!linked) {
				toast(
					locale === 'zh'
						? `未找到链接的便签：${target.split('#', 1)[0]}`
						: `Linked note not found: ${target.split('#', 1)[0]}`,
				);
				return;
			}
			if (linked.id === selected.id) {
				if (headingTarget && !scrollToCurrentHeading?.(headingTarget))
					toast(locale === 'zh' ? `未找到章节：${headingTarget}` : `Section not found: ${headingTarget}`);
				return;
			}
			await flushNoteCommit(selected.id);
			if (request !== wikiLinkRequest || !root.isConnected) return;
			const full = await fetchNoteForNavigation(linked.id, () => request === wikiLinkRequest && root.isConnected);
			if (!full) return;
			if (full.folderId) {
				for (const folder of noteFolderPath(noteFolders, full.folderId)) noteExpandedFolders.add(folder.id);
				setSelectedNoteFolderId(full.folderId);
			} else setSelectedNoteFolderId(null);
			pendingWikiHeading = headingTarget ? { noteId: full.id, heading: headingTarget } : null;
			history.pushState({}, '', `/notes/${encodeURIComponent(full.id)}`);
			paintNotes(notesData!, full.id, mobile);
		})().catch((error) => toast(errorMessage(error)));
	});
	root.addEventListener('keydown', (event) => {
		if (
			event.defaultPrevented ||
			event.isComposing ||
			event.altKey ||
			event.shiftKey ||
			(!event.ctrlKey && !event.metaKey) ||
			!['f', 's'].includes(event.key.toLocaleLowerCase())
		)
			return;
		event.preventDefault();
		if (event.key.toLocaleLowerCase() === 's') void flushNoteCommit(selected.id);
		else requestContentSearch();
	});
	const pendingState = noteCommitStates.get(selected.id);
	if (pendingState) paintNoteSaveStatus(selected.id, pendingState.status);
	title.addEventListener('input', () => {
		const normalized = title.value.replace(/[\r\n]+/g, ' ');
		if (normalized !== title.value) title.value = normalized;
		resizeTitle();
		const nextTitle = title.value.trim() || (locale === 'zh' ? '无标题便签' : 'Untitled note');
		optimisticallyUpdateNote(data, selected, { title: nextTitle });
		syncNoteTitle(selected, title);
		reorderVisibleNoteCards(data);
	});
	title.addEventListener('blur', () => {
		title.value = selected.title;
		resizeTitle();
		heading.classList.remove('is-editing');
		fitTitleDisplay();
		void flushNoteCommit(selected.id);
	});
	titleDisplay.addEventListener('click', openTitleEditor);
	title.addEventListener('keydown', (event) => {
		if (event.key !== 'Enter') return;
		event.preventDefault();
		title.blur();
	});
	const titleResizeObserver = new ResizeObserver(() => {
		if (!source.isConnected) {
			titleResizeObserver.disconnect();
			return;
		}
		if (heading.classList.contains('is-editing')) resizeTitle();
		else fitTitleDisplay();
	});
	titleResizeObserver.observe(source);
	const compose = root.querySelector<HTMLElement>('[data-note-compose]');
	const outline = root.querySelector<HTMLElement>('[data-note-outline]');
	let outlineController: NoteOutlineHandle | undefined;
	void import('../editor/markdownLivePreview')
		.then(
			({
				createMarkdownLivePreview,
				setMarkdownEditorViewOptions,
				scrollToMarkdownHeading,
				markdownHeadingPosition,
				openMarkdownSearch,
			}) => {
				if (!source.isConnected) return;
				const viewPreferences = noteViewPreferences(selected.id);
				const view = createMarkdownLivePreview(source, draftContent, {
					locale,
					livePreview: viewPreferences.editingMode === 'live',
					showLineNumbers: viewPreferences.lineNumbers,
					onChange: (value, immediate) => {
						const nextContent = value.replaceAll('\r', '');
						if (nextContent === draftContent) return;
						draftContent = nextContent;
						syncAiEmptyPrompt?.();
						optimisticallyUpdateNote(data, selected, { content: draftContent });
						reorderVisibleNoteCards(data);
						if (immediate) void flushNoteCommit(selected.id);
					},
					onHeadingsChange: (headings) => outlineController?.update(headings),
					onImageTooLarge: () =>
						toast(locale === 'zh' ? '图片超过 256 KB，暂不允许粘贴' : 'Images over 256 KB cannot be pasted yet'),
					onImageReadError: () => toast(locale === 'zh' ? '无法读取粘贴的图片' : 'Could not read the pasted image'),
				});
				source.addEventListener('truespace:note-view-preferences', (event) => {
					const next = (event as CustomEvent<NoteViewPreferences>).detail;
					if (!next || !view.dom.isConnected) return;
					setMarkdownEditorViewOptions(view, {
						livePreview: next.editingMode === 'live',
						showLineNumbers: next.lineNumbers,
					});
				});
				openContentSearch = () => openMarkdownSearch(view);
				scrollToCurrentHeading = (headingTarget) => scrollToMarkdownHeading(view, headingTarget);
				if (pendingWikiHeading?.noteId === selected.id) {
					const { heading: headingTarget } = pendingWikiHeading;
					pendingWikiHeading = null;
					requestAnimationFrame(() => {
						if (view.dom.isConnected && !scrollToMarkdownHeading(view, headingTarget))
							toast(locale === 'zh' ? `未找到章节：${headingTarget}` : `Section not found: ${headingTarget}`);
					});
				}
				if (searchRequested) {
					searchRequested = false;
					openContentSearch();
				}
				if (outline && compose) {
					outlineController = mountNoteOutline({
						outline,
						compose,
						view,
						locale,
						headingPosition: (id) => markdownHeadingPosition(view, id),
						scrollToHeading: (id) => {
							void scrollToMarkdownHeading(view, id);
						},
					});
				}
				let destroyAi: (() => void) | undefined;
				onDisconnect(source, () => {
					void flushNoteCommit(selected.id);
					destroyAi?.();
					outlineController?.destroy();
					titleResizeObserver.disconnect();
					view.destroy();
				});
				if (heading) view.scrollDOM.insertBefore(heading, view.contentDOM);
				view.requestMeasure();
				requestAnimationFrame(() => {
					if (!source.isConnected) return;
					view.requestMeasure();
					requestAnimationFrame(() => {
						if (!source.isConnected) return;
						source.classList.remove('note-source-pending');
						source.removeAttribute('aria-busy');
					});
				});
				let syncAiEmptyPrompt: (() => void) | undefined;
				void import('../editor/aiAssistant').then(({ bindMarkdownAiAssistant }) => {
					if (!source.isConnected) return;
					const ai = bindMarkdownAiAssistant(view, source, locale, {
						onError: (error) => toast(errorMessage(error)),
						noteId: selected.id,
						noteTitle: () => title.value.trim() || (locale === 'zh' ? '无标题便签' : 'Untitled note'),
						onTitleChange: (nextTitle) => {
							optimisticallyUpdateNote(data, selected, { title: nextTitle });
							title.value = nextTitle;
							resizeTitle();
							syncNoteTitle(selected, title);
							reorderVisibleNoteCards(data);
						},
					});
					destroyAi = ai.destroy;
					// onChange must call syncEmptyPrompt only — never destroy (that closed the review UI after DIFF).
					syncAiEmptyPrompt = ai.syncEmptyPrompt;
				});
			},
		)
		.catch((error) => {
			console.error('Markdown editor failed to load', error);
			renderNoteEditorLoadFailure(source, draftContent, actionButtons('[data-note-find]'), locale);
			for (const host of actionHosts) {
				const status = host.querySelector<HTMLElement>('[data-note-save-status]');
				if (!status) continue;
				status.dataset.state = 'failed';
				status.title = locale === 'zh' ? '编辑器加载失败' : 'Editor failed to load';
				status.setAttribute('aria-label', status.title);
			}
			toast(locale === 'zh' ? '编辑器加载失败，无法同步修改' : 'Editor failed to load; changes cannot sync');
		});
	actionButtons('[data-note-export]').forEach((button) =>
		button.addEventListener('click', () => {
			const objectUrl = URL.createObjectURL(new Blob([draftContent], { type: 'text/markdown;charset=utf-8' }));
			const anchor = document.createElement('a');
			anchor.href = objectUrl;
			anchor.download = `${(title.value.trim() || 'note').replace(/[\\/:*?"<>|]/g, '_')}.md`;
			anchor.click();
			URL.revokeObjectURL(objectUrl);
		}),
	);
	const updateStructure = (changes: NoteChanges) => {
		const leftCurrentView = optimisticallyUpdateNote(data, selected, changes);
		if (typeof changes.folderId === 'string') {
			for (const folder of noteFolderPath(noteFolders, changes.folderId)) noteExpandedFolders.add(folder.id);
		}
		if (leftCurrentView) {
			if (mobile && mobileNoteDialogOpen) history.back();
			else if (notesData) paintNotes(notesData);
			return;
		}
		syncNoteMetadata(selected);
		if (notesData) replaceNotesSidebar(notesData, selected.id);
	};
	actionButtons('[data-note-move]').forEach((button) =>
		button.addEventListener('click', async () => {
			const destination = await openFolderDialog(
				locale === 'zh' ? '移动便签' : 'Move note',
				noteFolders,
				selected.folderId ?? null,
			);
			if (destination === undefined || (!selected.archived && destination === (selected.folderId ?? null))) return;
			updateStructure({ archived: false, folderId: destination });
		}),
	);
	const pathRoots = new Set<HTMLElement>();
	root.querySelectorAll<HTMLElement>('.note-path').forEach((path) => pathRoots.add(path));
	actionRoot.querySelectorAll<HTMLElement>('.note-path').forEach((path) => pathRoots.add(path));
	for (const path of pathRoots) bindNotePath(path, selected);
	root
		.querySelector<HTMLFormElement>('[data-note-form]')
		?.addEventListener('submit', (event) => event.preventDefault());
	actionButtons('[data-note-pin], [data-note-pin-menu]').forEach((button) =>
		button.addEventListener('click', () => {
			optimisticallyUpdateNote(data, selected, { pinned: !selected.pinned });
			if (notesData) replaceNotesSidebar(notesData, selected.id);
			syncNotePinControls(selected);
		}),
	);
	actionButtons('[data-note-full-width]').forEach((button) =>
		button.addEventListener('click', () => {
			const preferences = noteViewPreferences(selected.id);
			applyNoteViewPreferences(
				selected.id,
				saveNoteViewPreferences(selected.id, { fullWidth: !preferences.fullWidth }),
			);
		}),
	);
	actionButtons('[data-note-font]').forEach((button) =>
		button.addEventListener('click', () => {
			const font = button.dataset.noteFont;
			if (font !== 'sans' && font !== 'serif') return;
			applyNoteViewPreferences(selected.id, saveNoteViewPreferences(selected.id, { font }));
		}),
	);
	actionButtons('[data-note-editing-mode]').forEach((button) =>
		button.addEventListener('click', () => {
			const preferences = noteViewPreferences(selected.id);
			applyNoteViewPreferences(
				selected.id,
				saveNoteViewPreferences(selected.id, {
					editingMode: preferences.editingMode === 'live' ? 'source' : 'live',
				}),
			);
		}),
	);
	actionButtons('[data-note-line-numbers]').forEach((button) =>
		button.addEventListener('click', () => {
			const preferences = noteViewPreferences(selected.id);
			applyNoteViewPreferences(
				selected.id,
				saveNoteViewPreferences(selected.id, { lineNumbers: !preferences.lineNumbers }),
			);
		}),
	);
	actionButtons('[data-note-archive]').forEach((button) =>
		button.addEventListener('click', () => updateStructure({ archived: !selected.archived })),
	);
	actionButtons('[data-note-delete]').forEach((button) =>
		button.addEventListener('click', () => void deleteNote(selected)),
	);
	root.querySelector('[data-note-close]')?.addEventListener('click', () => {
		if (mobileNoteDialogOpen) history.back();
		else
			void flushNoteCommit(selected.id).then(() => {
				root.closest('dialog')?.close();
				paintNotes(notesData ?? data, selected.id);
			});
	});
	if (mobile) {
		setFlushMobileNote(() => flushNoteCommit(selected.id));
		setMobileNoteId(selected.id);
	}
}

document.addEventListener('truespace:command:notes-find', () => {
	const openMobileEditor = document.querySelector<HTMLElement>('dialog[open] [data-note-editor-id]');
	const editor = openMobileEditor ?? document.querySelector<HTMLElement>('.note-editor-desktop[data-note-editor-id]');
	const source = editor?.querySelector<HTMLElement>('[data-note-source]');
	if (!source?.querySelector('.cm-editor')) return;
	editor?.querySelector<HTMLButtonElement>('[data-note-find]')?.click();
});
