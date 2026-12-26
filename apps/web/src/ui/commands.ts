import { locale } from '../i18n';
import { paintIcons } from './icons';
import { navigate } from '../shell';
import { createModalDialog, showModalDialog } from './dialogs';
import { controlButtonMarkup, html, iconMarkup, inputMarkup } from './markup';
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
		id: 'global.palette',
		scope: 'global',
		label: { zh: '打开命令中心', en: 'Open command center' },
		group: { zh: '全局', en: 'Global' },
		shortcuts: ['Mod+K'],
		allowInInput: true,
		run: () => openCommandPalette(),
	},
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
let chord: { stroke: string; expires: number } | null = null;
let installed = false;
let commandListId = 0;

function copy(value: { zh: string; en: string }): string {
	return locale === 'zh' ? value.zh : value.en;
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

function relevantCommands(includeUnavailable = false): AppCommand[] {
	const page = document.querySelector<HTMLElement>('.app-shell')?.dataset.page;
	return commands.filter(
		(command) =>
			(command.scope === 'global' || (page && command.scope === page)) &&
			(includeUnavailable || !command.when || command.when()),
	);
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

async function runCommand(command: AppCommand): Promise<void> {
	rememberRecent(command.id);
	await command.run();
}

export const MAX_RECENT_COMMANDS_STORAGE_CHARACTERS = 4 * 1024;
const RECENT_COMMAND_ID = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export function normalizeRecentCommands(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > 8) return null;
	const commands = value.filter((item): item is string => typeof item === 'string' && RECENT_COMMAND_ID.test(item));
	return commands.length === value.length ? [...new Set(commands)] : null;
}

function recentCommands(): string[] {
	try {
		const raw = localStorage.getItem('r2_recent_commands');
		if (raw === null) return [];
		if (raw.length > MAX_RECENT_COMMANDS_STORAGE_CHARACTERS) {
			localStorage.removeItem('r2_recent_commands');
			return [];
		}
		const commands = normalizeRecentCommands(JSON.parse(raw));
		if (commands) return commands;
		localStorage.removeItem('r2_recent_commands');
		return [];
	} catch {
		try {
			localStorage.removeItem('r2_recent_commands');
		} catch {
			// Storage access is optional.
		}
		return [];
	}
}

function rememberRecent(id: string): void {
	if (id === 'global.palette' || id === 'global.shortcuts') return;
	if (!RECENT_COMMAND_ID.test(id)) return;
	const next = [id, ...recentCommands().filter((item) => item !== id)].slice(0, 8);
	try {
		localStorage.setItem('r2_recent_commands', JSON.stringify(next));
	} catch {
		// Command execution must not depend on preference persistence.
	}
}

function openCommandList(kind: 'palette' | 'shortcuts'): void {
	const existing = document.querySelector<HTMLDialogElement>(`.command-dialog[data-command-kind="${kind}"]`);
	if (existing?.open) {
		existing.close();
		return;
	}
	const dialog = createModalDialog('medium', 'command-dialog');
	dialog.dataset.commandKind = kind;
	const title =
		kind === 'palette'
			? locale === 'zh'
				? '命令中心'
				: 'Command center'
			: locale === 'zh'
				? '快捷键'
				: 'Keyboard shortcuts';
	const placeholder = locale === 'zh' ? '搜索命令…' : 'Search commands…';
	const listboxId = `command-results-${++commandListId}`;
	dialog.setAttribute('aria-label', title);
	dialog.innerHTML = `<div class="command-shell"><header><div><strong>${title}</strong><small>${kind === 'palette' ? (locale === 'zh' ? '输入命令并按 Enter 执行' : 'Type a command and press Enter') : locale === 'zh' ? '会优先显示当前模块' : 'Current module is shown first'}</small></div><kbd>Esc</kbd></header><label class="command-search"><span class="visually-hidden">${placeholder}</span>${inputMarkup({ type: 'search', attributes: { role: 'combobox', 'aria-autocomplete': 'list', 'aria-controls': listboxId, 'aria-expanded': true, placeholder, autocomplete: 'off', spellcheck: 'false' } })}</label><div class="command-results" id="${listboxId}" role="listbox"></div></div>`;
	const input = dialog.querySelector<HTMLInputElement>('input')!;
	const results = dialog.querySelector<HTMLElement>('.command-results')!;
	const setActiveOption = (items: HTMLButtonElement[], active: number) => {
		items.forEach((item, index) => {
			item.classList.toggle('active', index === active);
			item.setAttribute('aria-selected', String(index === active));
		});
		const activeItem = items[active];
		if (activeItem) input.setAttribute('aria-activedescendant', activeItem.id);
		else input.removeAttribute('aria-activedescendant');
	};
	const paint = () => {
		const query = input.value;
		const recent = recentCommands();
		const source = relevantCommands(kind === 'shortcuts').filter(
			(command) => kind !== 'palette' || command.id !== 'global.palette',
		);
		const filtered = source
			.filter((command) =>
				fuzzyMatch([copy(command.label), copy(command.group), ...(command.keywords ?? [])].join(' '), query),
			)
			.sort((left, right) => {
				const page = document.querySelector<HTMLElement>('.app-shell')?.dataset.page;
				if (left.scope === page && right.scope !== page) return -1;
				if (right.scope === page && left.scope !== page) return 1;
				if (kind === 'palette' && !query) {
					const leftRecent = recent.indexOf(left.id);
					const rightRecent = recent.indexOf(right.id);
					if (leftRecent >= 0 || rightRecent >= 0)
						return (leftRecent < 0 ? 99 : leftRecent) - (rightRecent < 0 ? 99 : rightRecent);
				}
				return copy(left.label).localeCompare(copy(right.label));
			});
		results.innerHTML = filtered.length
			? filtered
					.map((command, index) =>
						controlButtonMarkup({
							content: `<span><strong>${html(copy(command.label))}</strong><small>${html(copy(command.group))}</small></span><span class="command-shortcuts">${shortcutMarkup(command.shortcuts)}</span>`,
							className: `command-result ${index === 0 ? 'active' : ''}`,
							attributes: {
								role: 'option',
								id: `${listboxId}-option-${index}`,
								tabindex: -1,
								'aria-selected': index === 0,
								'data-command-result': command.id,
							},
						}),
					)
					.join('')
			: `<div class="command-empty">${locale === 'zh' ? '没有匹配的命令' : 'No matching commands'}</div>`;
		paintIcons(results);
		const items = [...results.querySelectorAll<HTMLButtonElement>('[data-command-result]')];
		setActiveOption(items, items.length ? 0 : -1);
		items.forEach((button) =>
			button.addEventListener('click', () => {
				const command = commandById.get(button.dataset.commandResult!);
				if (!command) return;
				dialog.close();
				void runCommand(command);
			}),
		);
	};
	input.addEventListener('input', paint);
	dialog.addEventListener('keydown', (event) => {
		const items = [...results.querySelectorAll<HTMLButtonElement>('[data-command-result]')];
		if (!items.length) return;
		let active = Math.max(
			0,
			items.findIndex((item) => item.classList.contains('active')),
		);
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			active = (active + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
			setActiveOption(items, active);
			items[active].scrollIntoView({ block: 'nearest' });
		} else if (event.key === 'Enter') {
			event.preventDefault();
			items[active].click();
		}
	});
	dialog.addEventListener(
		'close',
		() => {
			input.setAttribute('aria-expanded', 'false');
			input.removeAttribute('aria-activedescendant');
		},
		{ once: true },
	);
	paint();
	showModalDialog(dialog, { dismissOnBackdrop: true });
	input.focus();
}

export function openCommandPalette(): void {
	openCommandList('palette');
}

export function openShortcutHelp(): void {
	if (isDesktop) {
		void desktopInvoke('desktop_open_shortcuts').catch(console.error);
		return;
	}
	openCommandList('shortcuts');
}

/** Reuse the command registry in a lightweight, non-blocking native reference window. */
export async function renderShortcutWindow(): Promise<void> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	const current = getCurrentWindow();
	const root = document.querySelector<HTMLElement>('#app')!;
	const paintWindow = () => {
		const title = locale === 'zh' ? '快捷键' : 'Keyboard shortcuts';
		document.title = `${title} · TrueSpace`;
		const bar = document.querySelector('#desktop-window-bar');
		if (bar) bar.textContent = title;
		root.innerHTML = `<main class="shortcut-window"><label class="command-search"><span class="visually-hidden">${title}</span>${inputMarkup({ type: 'search', attributes: { placeholder: locale === 'zh' ? '搜索快捷键…' : 'Search shortcuts…', 'aria-label': title } })}</label><div class="command-results" role="region" aria-label="${title}"></div></main>`;
		const input = root.querySelector<HTMLInputElement>('input')!;
		const results = root.querySelector<HTMLElement>('.command-results')!;
		const paint = () => {
			const filtered = commands.filter(
				(command) =>
					command.shortcuts?.length &&
					fuzzyMatch(
						`${copy(command.label)} ${copy(command.group)} ${(command.keywords ?? []).join(' ')}`,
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
				: `<p class="command-empty" role="status">${locale === 'zh' ? '没有匹配的快捷键' : 'No matching shortcuts'}</p>`;
			paintIcons(results);
		};
		input.addEventListener('input', paint);
		paint();
		input.focus();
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
			for (const node of pending)
				if (node.isConnected && ![...pending].some((other) => other !== node && other.contains(node)))
					syncCommandHints(node);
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
	document.addEventListener('truespace:open-palette', openCommandPalette);
	const stopHints = installCommandHintSync();
	addEventListener('pagehide', stopHints, { once: true });
	document.addEventListener('keydown', (event) => {
		if (event.defaultPrevented || event.isComposing) return;
		const stroke = eventStroke(event);
		const modalOpen = Boolean(document.querySelector('dialog[open]'));
		const editable = isEditable(event.target);
		const now = performance.now();
		if (chord && chord.expires <= now) chord = null;
		const prefix = chord && chord.expires > now ? `${chord.stroke} ${stroke}` : stroke;
		const candidates = relevantCommands().filter((command) =>
			(command.shortcuts ?? []).some((shortcut) => shortcut.toUpperCase() === prefix.toUpperCase()),
		);
		const possibleChord = relevantCommands().some((command) =>
			(command.shortcuts ?? []).some((shortcut) => shortcut.toUpperCase().startsWith(`${stroke.toUpperCase()} `)),
		);
		if (!chord && possibleChord && !editable && !modalOpen) {
			event.preventDefault();
			chord = { stroke, expires: now + 1200 };
			return;
		}
		chord = null;
		const command = candidates.find(
			(candidate) => (!editable || candidate.allowInInput) && (!modalOpen || candidate.id.startsWith('global.')),
		);
		if (!command) return;
		event.preventDefault();
		void runCommand(command);
	});
}
