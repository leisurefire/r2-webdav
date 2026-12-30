import { workspaceText } from '../i18n/workspace';
import { locale } from '../i18n';
import { paintIcons } from './icons';
import { navigate } from '../shell';
import { createModalDialog, showModalDialog } from './dialogs';
import { html, iconMarkup, inputMarkup } from './markup';
import { desktopInvoke, isDesktop } from '../platform/desktop';
import { initializeSettingsSync } from '../platform/desktopSettings';

type CommandScope = 'global' | 'files' | 'calendar' | 'notes' | 'links';

export interface AppCommand {
	id: string;
	scope: CommandScope;
	label: { zh: string; en: string };
	group: { zh: string; en: string };
	shortcuts?: string[];
	keywords?: string[];
	allowInInput?: boolean;
	when?: () => boolean;
	run: () => void | Promise<void>;
}

const emit = (name: string): void => {
	document.dispatchEvent(new CustomEvent(`truespace:command:${name}`));
};
const go = (path: string) => () => navigate(path);

function activeNoteEditor(): HTMLElement | null {
	return (
		document.querySelector<HTMLElement>('dialog[open] [data-note-editor-id]') ??
		document.querySelector<HTMLElement>('.note-editor-desktop[data-note-editor-id]')
	);
}

export function isActiveNoteEditorReady(): boolean {
	return Boolean(activeNoteEditor()?.querySelector('.note-source .cm-editor'));
}

const commands: AppCommand[] = [
	{
		id: 'global.shortcuts',
		scope: 'global',
		label: { zh: '查看快捷键', en: 'Show keyboard shortcuts' },
		group: { zh: '全局', en: 'Global' },
		shortcuts: ['?'],
		run: () => openShortcutHelp(),
	},
	{
		id: 'global.settings',
		scope: 'global',
		label: { zh: '打开设置', en: 'Open settings' },
		group: { zh: '全局', en: 'Global' },
		shortcuts: ['Mod+,'],
		allowInInput: true,
		when: () => Boolean(document.querySelector('.app-shell')),
		run: () => {
			document.dispatchEvent(new CustomEvent('truespace:open-settings'));
		},
	},
	{
		id: 'navigate.files',
		scope: 'global',
		label: { zh: '前往文件', en: 'Go to files' },
		group: { zh: '导航', en: 'Navigation' },
		shortcuts: ['G F'],
		keywords: ['storage'],
		when: () => Boolean(document.querySelector('.app-shell')),
		run: go('/files'),
	},
	{
		id: 'navigate.calendar',
		scope: 'global',
		label: { zh: '前往日历', en: 'Go to calendar' },
		group: { zh: '导航', en: 'Navigation' },
		shortcuts: ['G C'],
		when: () => Boolean(document.querySelector('.app-shell')),
		run: go('/calendar'),
	},
	{
		id: 'navigate.notes',
		scope: 'global',
		label: { zh: '前往便签', en: 'Go to notes' },
		group: { zh: '导航', en: 'Navigation' },
		shortcuts: ['G N'],
		when: () => Boolean(document.querySelector('.app-shell')),
		run: go('/notes'),
	},
	{
		id: 'navigate.links',
		scope: 'global',
		label: { zh: '前往书签', en: 'Go to bookmarks' },
		group: { zh: '导航', en: 'Navigation' },
		shortcuts: ['G L'],
		when: () => Boolean(document.querySelector('.app-shell')),
		run: go('/links'),
	},
	{
		id: 'files.upload',
		scope: 'files',
		label: { zh: '上传文件', en: 'Upload files' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['U'],
		run: () => emit('files-upload'),
	},
	{
		id: 'files.new-folder',
		scope: 'files',
		label: { zh: '新建文件夹', en: 'New folder' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['Shift+N'],
		run: () => emit('files-new-folder'),
	},
	{
		id: 'files.refresh',
		scope: 'files',
		label: { zh: '刷新文件', en: 'Refresh files' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['R'],
		run: () => emit('files-refresh'),
	},
	{
		id: 'files.search',
		scope: 'files',
		label: { zh: '搜索当前文件夹', en: 'Search current folder' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['/'],
		run: () => emit('files-search'),
	},
	{
		id: 'files.parent',
		scope: 'files',
		label: { zh: '返回上级目录', en: 'Go to parent folder' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['Alt+ArrowUp'],
		when: () => Boolean(document.querySelector('.file-layout')),
		run: () => emit('files-parent'),
	},
	{
		id: 'files.rename',
		scope: 'files',
		label: { zh: '重命名当前项目', en: 'Rename focused item' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['F2'],
		when: () => Boolean(document.activeElement?.closest('.file-card')),
		run: () => emit('files-rename'),
	},
	{
		id: 'files.delete',
		scope: 'files',
		label: { zh: '删除当前项目', en: 'Delete focused item' },
		group: { zh: '文件', en: 'Files' },
		shortcuts: ['Delete'],
		when: () => Boolean(document.activeElement?.closest('.file-card')),
		run: () => emit('files-delete'),
	},
	{
		id: 'calendar.today',
		scope: 'calendar',
		label: { zh: '回到今天', en: 'Go to today' },
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: ['T'],
		run: () => emit('calendar-today'),
	},
	{
		id: 'calendar.create',
		scope: 'calendar',
		label: { zh: '新建日程', en: 'Create event' },
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: ['C'],
		run: () => emit('calendar-create'),
	},
	...(['month', 'week', 'day', 'agenda'] as const).map((view) => ({
		id: `calendar.view-${view}`,
		scope: 'calendar' as const,
		label: {
			zh: `切换到${{ month: '月', week: '周', day: '日', agenda: '日程' }[view]}视图`,
			en: `Switch to ${view} view`,
		},
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: [view === 'agenda' ? 'A' : view.slice(0, 1).toUpperCase()],
		run: () => emit(`calendar-view-${view}`),
	})),
	{
		id: 'calendar.previous',
		scope: 'calendar',
		label: { zh: '上一日期范围', en: 'Previous date range' },
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: ['PageUp'],
		run: () => emit('calendar-previous'),
	},
	{
		id: 'calendar.next',
		scope: 'calendar',
		label: { zh: '下一日期范围', en: 'Next date range' },
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: ['PageDown'],
		run: () => emit('calendar-next'),
	},
	...(
		[
			['left', 'ArrowLeft', -1, '选择前一天', 'Select previous day'],
			['right', 'ArrowRight', 1, '选择后一天', 'Select next day'],
			['up', 'ArrowUp', -7, '选择上一周', 'Select previous week'],
			['down', 'ArrowDown', 7, '选择下一周', 'Select next week'],
		] as const
	).map(([id, shortcut, days, zh, en]) => ({
		id: `calendar.cursor-${id}`,
		scope: 'calendar' as const,
		label: { zh, en },
		group: { zh: '日历', en: 'Calendar' },
		shortcuts: [shortcut],
		when: () => Boolean(document.querySelector('#calendar-view')),
		run: () => emit(`calendar-move-${days}`),
	})),
	{
		id: 'notes.create',
		scope: 'notes',
		label: { zh: '新建便签', en: 'New note' },
		group: { zh: '便签', en: 'Notes' },
		shortcuts: ['Mod+N'],
		allowInInput: true,
		run: () => emit('notes-create'),
	},
	{
		id: 'notes.search',
		scope: 'notes',
		label: { zh: '搜索便签', en: 'Search notes' },
		group: { zh: '便签', en: 'Notes' },
		shortcuts: ['Mod+Shift+F'],
		allowInInput: true,
		run: () => emit('notes-search'),
	},
	{
		id: 'notes.find',
		scope: 'notes',
		label: { zh: '查找当前便签内容', en: 'Find in current note' },
		group: { zh: '便签', en: 'Notes' },
		shortcuts: ['Mod+F'],
		keywords: ['正文', '文章', 'content', 'find'],
		when: isActiveNoteEditorReady,
		run: () => emit('notes-find'),
	},
	{
		id: 'notes.sync',
		scope: 'notes',
		label: { zh: '立即同步便签', en: 'Sync notes now' },
		group: { zh: '便签', en: 'Notes' },
		shortcuts: ['Mod+S'],
		allowInInput: true,
		run: () => emit('notes-sync'),
	},
	{
		id: 'links.search',
		scope: 'links',
		label: { zh: '搜索当前书签', en: 'Search current bookmarks' },
		group: { zh: '书签', en: 'Bookmarks' },
		shortcuts: ['/'],
		run: () => emit('links-search'),
	},
	{
		id: 'links.refresh',
		scope: 'links',
		label: { zh: '刷新书签', en: 'Refresh bookmarks' },
		group: { zh: '书签', en: 'Bookmarks' },
		shortcuts: ['R'],
		run: () => emit('links-refresh'),
	},
];

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const commandById = new Map(commands.map((command) => [command.id, command]));
// Resolve a keystroke before checking the page or any command-specific DOM state.
const byShortcut = new Map<string, AppCommand[]>();
const chordStarts = new Map<string, AppCommand[]>();
function indexCommand(index: Map<string, AppCommand[]>, stroke: string, command: AppCommand) {
	const existing = index.get(stroke);
	if (existing) existing.push(command);
	else index.set(stroke, [command]);
}
for (const command of commands) {
	for (const shortcut of command.shortcuts ?? []) {
		const value = shortcut.toUpperCase();
		indexCommand(byShortcut, value, command);
		const space = value.indexOf(' ');
		if (space > 0) indexCommand(chordStarts, value.slice(0, space), command);
	}
}
let chord: { stroke: string; expires: number } | null = null;
let installed = false;

function copy(value: { zh: string; en: string }): string {
	return value[locale];
}

function isEditable(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.matches('input, textarea, select, [contenteditable="true"]') || Boolean(target.closest('.cm-editor')))
	);
}

function eventStroke(event: KeyboardEvent): string {
	const modifiers: string[] = [];
	if (event.metaKey || event.ctrlKey) modifiers.push('Mod');
	if (event.altKey) modifiers.push('Alt');
	if (event.shiftKey && event.key !== '?') modifiers.push('Shift');
	let key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
	if (event.key === '?') key = '?';
	return [...modifiers, key].join('+');
}

function relevantCommands(): AppCommand[] {
	const page = document.querySelector<HTMLElement>('.app-shell')?.dataset.page;
	return commands.filter((command) => command.scope === 'global' || command.scope === page);
}

function fuzzyMatch(value: string, query: string): boolean {
	const haystack = value.toLocaleLowerCase();
	const needle = query.trim().toLocaleLowerCase();
	if (!needle) return true;
	let cursor = 0;
	for (const character of needle) {
		cursor = haystack.indexOf(character, cursor);
		if (cursor < 0) return false;
		cursor += 1;
	}
	return true;
}

function keyName(part: string): string {
	if (part === 'Mod') return isMac ? 'Cmd' : 'Ctrl';
	if (part === 'Alt' && isMac) return 'Option';
	return ({ PageUp: 'PgUp', PageDown: 'PgDn', Delete: 'Del' } as Record<string, string>)[part] ?? part;
}

export function formatShortcut(shortcut: string): string {
	return shortcut
		.split(' ')
		.map((stroke) => stroke.split('+').map(keyName).join('+'))
		.join('  ');
}

function ariaShortcut(shortcut: string): string {
	return shortcut
		.split(' ')
		.map((stroke) =>
			stroke
				.split('+')
				.map((part) => (part === 'Mod' ? (isMac ? 'Meta' : 'Control') : part === '?' ? 'Shift+/' : part))
				.join('+'),
		)
		.join(' ');
}

function shortcutMarkup(shortcuts: string[] = []): string {
	const glyphs: Record<string, string> = {
		ArrowUp: 'arrow-up',
		ArrowDown: 'arrow-down',
		ArrowLeft: 'arrow-left',
		ArrowRight: 'arrow-right',
		Enter: 'corner-down-left',
		Cmd: 'command',
		Option: 'option',
	};
	return shortcuts
		.map((shortcut) => {
			const keys = formatShortcut(shortcut);
			const visual = keys
				.split('  ')
				.map((stroke) =>
					stroke
						.split('+')
						.map((key) => (glyphs[key] ? iconMarkup(glyphs[key]) : html(key)))
						.join('+'),
				)
				.join('  ');
			return `<kbd aria-label="${html(keys)}">${visual}</kbd>`;
		})
		.join('');
}

function shortcutReferenceMarkup(title: string): string {
	const placeholder = workspaceText('shortcutSearch');
	return `<label class="command-search"><span class="visually-hidden">${placeholder}</span>${inputMarkup({ type: 'search', attributes: { placeholder } })}</label><div class="command-results" role="region" aria-label="${title}" tabindex="0"></div>`;
}

function bindShortcutReference(root: HTMLElement, source: AppCommand[]): void {
	const input = root.querySelector<HTMLInputElement>('input')!;
	const results = root.querySelector<HTMLElement>('.command-results')!;
	const paint = () => {
		const filtered = source.filter(
			(command) =>
				command.shortcuts?.length &&
				fuzzyMatch(
					[
						copy(command.label),
						copy(command.group),
						...command.shortcuts.map(formatShortcut),
						...(command.keywords ?? []),
					].join(' '),
					input.value,
				),
		);
		results.innerHTML = filtered.length
			? filtered
					.map(
						(command) =>
							`<div class="command-result"><span><strong>${html(copy(command.label))}</strong><small>${html(copy(command.group))}</small></span><span class="command-shortcuts">${shortcutMarkup(command.shortcuts)}</span></div>`,
					)
					.join('')
			: `<p class="command-empty" role="status">${workspaceText('noShortcuts')}</p>`;
		paintIcons(results);
	};
	input.addEventListener('input', paint);
	paint();
	input.focus();
}

export function openShortcutHelp(): void {
	if (isDesktop) {
		void desktopInvoke('desktop_open_shortcuts').catch(console.error);
		return;
	}
	const existing = document.querySelector<HTMLDialogElement>('.command-dialog[open]');
	if (existing) {
		existing.close();
		return;
	}
	const title = workspaceText('shortcuts');
	const dialog = createModalDialog('medium', 'command-dialog');
	dialog.setAttribute('aria-label', title);
	dialog.innerHTML = `<div class="command-shell"><header><strong>${title}</strong><kbd>Esc</kbd></header>${shortcutReferenceMarkup(title)}</div>`;
	showModalDialog(dialog, { dismissOnBackdrop: true });
	const source = relevantCommands().sort(
		(left, right) => Number(left.scope === 'global') - Number(right.scope === 'global'),
	);
	bindShortcutReference(dialog, source);
}

/** Reuse the command registry in a lightweight, non-blocking native reference window. */
export async function renderShortcutWindow(): Promise<void> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	const current = getCurrentWindow();
	const root = document.querySelector<HTMLElement>('#app')!;
	const paintWindow = () => {
		const title = workspaceText('shortcuts');
		document.title = `${title} · TrueSpace`;
		const bar = document.querySelector('#desktop-window-bar');
		if (bar) bar.textContent = title;
		root.innerHTML = `<main class="shortcut-window">${shortcutReferenceMarkup(title)}</main>`;
		bindShortcutReference(root, commands);
	};
	paintWindow();
	const stopSync = initializeSettingsSync({ onLocaleChange: paintWindow });
	addEventListener('pagehide', stopSync, { once: true });
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape') void current.close().catch(console.error);
	});
}

export function syncCommandHints(root: ParentNode = document): void {
	const elements = [...root.querySelectorAll<HTMLElement>('[data-command-id]')];
	if (root instanceof HTMLElement && root.matches('[data-command-id]')) elements.unshift(root);
	elements.forEach((element) => {
		const command = commandById.get(element.dataset.commandId!);
		const shortcut = command?.shortcuts?.[0];
		if (!command || !shortcut) return;
		const label =
			element.dataset.commandTitle || element.getAttribute('aria-label') || element.title || copy(command.label);
		element.dataset.commandTitle = label;
		element.title = `${label} (${formatShortcut(shortcut)})`;
		const hint = element.querySelector('kbd[aria-hidden="true"]');
		if (hint) hint.textContent = formatShortcut(shortcut);
		element.setAttribute('aria-keyshortcuts', ariaShortcut(shortcut));
	});
}

/** Scan only inserted UI, not every editor/tree node on each document mutation. */
export function installCommandHintSync(): () => void {
	let hintFrame = 0;
	const pending = new Set<HTMLElement>();
	const observer = new MutationObserver((records) => {
		for (const record of records)
			for (const node of record.addedNodes) {
				if (
					node instanceof HTMLElement &&
					(node.matches('[data-command-id]') || node.querySelector('[data-command-id]'))
				)
					pending.add(node);
			}
		if (!pending.size || hintFrame) return;
		hintFrame = requestAnimationFrame(() => {
			hintFrame = 0;
			for (const node of pending) {
				if (!node.isConnected) continue;
				let ancestor = node.parentElement;
				while (ancestor && !pending.has(ancestor)) ancestor = ancestor.parentElement;
				if (!ancestor) syncCommandHints(node);
			}
			pending.clear();
		});
	});
	observer.observe(document.body, { childList: true, subtree: true });
	syncCommandHints();
	return () => {
		observer.disconnect();
		cancelAnimationFrame(hintFrame);
		pending.clear();
	};
}

export function installCommandSystem(): void {
	if (installed) return;
	installed = true;
	document.addEventListener('truespace:open-shortcuts', openShortcutHelp);
	const stopHints = installCommandHintSync();
	addEventListener('pagehide', stopHints, { once: true });
	document.addEventListener('keydown', (event) => {
		if (event.defaultPrevented || event.isComposing) return;
		const stroke = eventStroke(event).toUpperCase();
		const previous = chord && chord.expires > performance.now() ? chord : null;
		chord = null;
		const candidates = byShortcut.get(previous ? `${previous.stroke} ${stroke}` : stroke);
		const starts = previous ? undefined : chordStarts.get(stroke);
		if (!candidates && !starts) return;
		const editable = isEditable(event.target);
		if (editable && !candidates?.some((command) => command.allowInInput)) return;
		const modalOpen = Boolean(document.querySelector('dialog[open]'));
		const page = document.querySelector<HTMLElement>('.app-shell')?.dataset.page;
		const available = (command: AppCommand) =>
			(command.scope === 'global' || command.scope === page) &&
			(!editable || command.allowInInput) &&
			(!modalOpen || command.id.startsWith('global.')) &&
			(!command.when || command.when());
		if (!editable && !modalOpen && starts?.some(available)) {
			event.preventDefault();
			chord = { stroke, expires: performance.now() + 1200 };
			return;
		}
		const command = candidates?.find(available);
		if (!command) return;
		event.preventDefault();
		void command.run();
	});
}
