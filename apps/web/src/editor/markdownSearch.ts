import { EditorSelection, type Extension } from '@codemirror/state';
import {
	SearchQuery,
	closeSearchPanel,
	findNext,
	findPrevious,
	getSearchQuery,
	openSearchPanel,
	search,
	setSearchQuery,
} from '@codemirror/search';
import { EditorView, keymap, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view';
import { CaseSensitive, ChevronDown, ChevronUp, WholeWord, X, createElement, type IconNode } from 'lucide';
import { createButtonElement, createInputElement } from '../ui/elements';
import { MOBILE_VIEWPORT_QUERY } from '../ui/viewport';

type SearchLocale = 'zh' | 'en';
type SearchMatch = { from: number; to: number };

let searchPanelId = 0;

interface SearchCopy {
	label: string;
	placeholder: string;
	previous: string;
	next: string;
	matchCase: string;
	wholeWord: string;
	close: string;
	empty: string;
	noResults: string;
	result(current: number, total: number): string;
	status(current: number, total: number): string;
}

const SEARCH_COPY: Record<SearchLocale, SearchCopy> = {
	zh: {
		label: '查找便签正文',
		placeholder: '查找正文…',
		previous: '上一个匹配项',
		next: '下一个匹配项',
		matchCase: '区分大小写',
		wholeWord: '全字匹配',
		close: '关闭查找',
		empty: '输入关键词开始查找',
		noResults: '无结果',
		result: (current, total) => `${current} / ${total}`,
		status: (current, total) => `第 ${current} 个匹配项，共 ${total} 个`,
	},
	en: {
		label: 'Find in note content',
		placeholder: 'Find in content…',
		previous: 'Previous match',
		next: 'Next match',
		matchCase: 'Match case',
		wholeWord: 'Match whole word',
		close: 'Close find',
		empty: 'Type to find in this note',
		noResults: 'No results',
		result: (current, total) => `${current} / ${total}`,
		status: (current, total) => `Match ${current} of ${total}`,
	},
};

function searchButton(label: string, icon: IconNode, className = ''): HTMLButtonElement {
	const button = createButtonElement({
		className: `note-search-action ${className}`.trim(),
		title: label,
		label,
	});
	button.append(createElement(icon));
	return button;
}

function searchMatches(view: EditorView, query: SearchQuery): SearchMatch[] {
	if (!query.valid || !query.search) return [];
	const matches: SearchMatch[] = [];
	const cursor = query.getCursor(view.state);
	for (let next = cursor.next(); !next.done; next = cursor.next()) matches.push(next.value);
	return matches;
}

function matchIndexAtOrAfter(matches: SearchMatch[], anchor: number): number {
	if (!matches.length) return -1;
	let low = 0;
	let high = matches.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (matches[middle].to < anchor) low = middle + 1;
		else high = middle;
	}
	return low < matches.length ? low : 0;
}

class NoteSearchPanel implements Panel {
	readonly dom: HTMLElement;
	readonly top = true;

	private query: SearchQuery;
	private matches: SearchMatch[];
	private readonly form: HTMLFormElement;
	private readonly input: HTMLInputElement;
	private readonly count: HTMLElement;
	private readonly previousButton: HTMLButtonElement;
	private readonly nextButton: HTMLButtonElement;
	private readonly caseButton: HTMLButtonElement;
	private readonly wordButton: HTMLButtonElement;
	private readonly copy: SearchCopy;
	private readonly panelId = `note-content-search-${++searchPanelId}`;
	private trigger: HTMLButtonElement | null = null;
	private panelContainer: HTMLElement | null = null;
	private popup: HTMLDialogElement | null = null;
	private cleanup: Array<() => void> = [];
	private restoreFocus = false;

	constructor(
		private readonly view: EditorView,
		locale: SearchLocale,
	) {
		this.copy = SEARCH_COPY[locale];
		this.query = getSearchQuery(view.state);
		this.matches = searchMatches(view, this.query);

		const panel = document.createElement('div');
		panel.className = 'note-search-panel';
		this.form = document.createElement('form');
		this.form.className = 'note-search-form';
		this.form.id = this.panelId;
		this.form.setAttribute('role', 'search');
		this.form.setAttribute('aria-label', this.copy.label);
		this.form.addEventListener('submit', (event) => event.preventDefault());
		this.form.addEventListener('keydown', (event) => this.keydown(event));

		const field = document.createElement('label');
		field.className = 'note-search-field';
		const hiddenLabel = document.createElement('span');
		hiddenLabel.className = 'visually-hidden';
		hiddenLabel.textContent = this.copy.label;
		this.input = createInputElement({ type: 'search' });
		this.input.name = 'search';
		this.input.placeholder = this.copy.placeholder;
		this.input.autocomplete = 'off';
		this.input.spellcheck = false;
		this.input.value = this.query.search;
		this.input.setAttribute('main-field', 'true');
		this.input.addEventListener('input', () => this.commit(true));
		field.append(hiddenLabel, this.input);

		this.count = document.createElement('span');
		this.count.className = 'note-search-count';
		this.count.setAttribute('role', 'status');
		this.count.setAttribute('aria-live', 'polite');

		this.previousButton = searchButton(`${this.copy.previous} (Shift+Enter)`, ChevronUp);
		this.previousButton.setAttribute('aria-keyshortcuts', 'Shift+Enter');
		this.previousButton.addEventListener('click', () => findPrevious(this.view));
		this.nextButton = searchButton(`${this.copy.next} (Enter)`, ChevronDown);
		this.nextButton.setAttribute('aria-keyshortcuts', 'Enter');
		this.nextButton.addEventListener('click', () => findNext(this.view));
		this.caseButton = searchButton(this.copy.matchCase, CaseSensitive, 'note-search-toggle');
		this.caseButton.addEventListener('click', () => {
			this.caseButton.setAttribute('aria-pressed', String(this.caseButton.getAttribute('aria-pressed') !== 'true'));
			this.commit(true);
		});
		this.wordButton = searchButton(this.copy.wholeWord, WholeWord, 'note-search-toggle');
		this.wordButton.addEventListener('click', () => {
			this.wordButton.setAttribute('aria-pressed', String(this.wordButton.getAttribute('aria-pressed') !== 'true'));
			this.commit(true);
		});
		const close = searchButton(`${this.copy.close} (Esc)`, X, 'note-search-close');
		close.setAttribute('aria-keyshortcuts', 'Escape');
		close.addEventListener('click', () => this.requestClose(true));

		const controls = document.createElement('div');
		controls.className = 'note-search-controls';
		controls.append(this.previousButton, this.nextButton, this.caseButton, this.wordButton, close);
		this.form.append(field, this.count, controls);
		panel.append(this.form);
		this.dom = panel;
		this.syncControls();
		this.paintCount();
	}

	mount(): void {
		this.trigger = this.resolveTrigger();
		if (this.trigger) {
			this.panelContainer = this.dom.parentElement;
			this.panelContainer?.classList.add('note-search-portal-active');
			this.trigger.setAttribute('aria-expanded', 'true');
			this.trigger.setAttribute('aria-controls', this.panelId);
			this.trigger.classList.add('selected');
			if (this.isMobile()) this.mountPopup();
			else this.mountDropdown();
		}
		this.input.focus();
		this.input.select();
	}

	destroy(): void {
		for (const dispose of this.cleanup.splice(0)) dispose();
		this.panelContainer?.classList.remove('note-search-portal-active');
		this.form.classList.remove('note-content-search-dropdown', 'note-search-popup-panel');
		if (this.popup) {
			if (this.popup.open) this.popup.close();
			this.popup.remove();
			this.popup = null;
		} else if (this.trigger && this.form.parentElement === document.body) this.form.remove();
		if (this.trigger) {
			this.trigger.setAttribute('aria-expanded', 'false');
			if (this.trigger.getAttribute('aria-controls') === this.panelId) this.trigger.removeAttribute('aria-controls');
			this.trigger.classList.remove('selected');
			if (this.restoreFocus && this.trigger.isConnected) this.trigger.focus({ preventScroll: true });
		}
	}

	update(update: ViewUpdate): void {
		const query = getSearchQuery(update.state);
		let refreshMatches = update.docChanged;
		if (!query.eq(this.query)) {
			this.query = query;
			this.input.value = query.search;
			this.syncControls();
			refreshMatches = true;
		}
		if (refreshMatches) this.matches = searchMatches(this.view, this.query);
		if (
			refreshMatches ||
			update.selectionSet ||
			update.transactions.some((transaction) => transaction.effects.length)
		) {
			this.paintCount();
		}
	}

	private keydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') this.restoreFocus = true;
		if (runScopeHandlers(this.view, event, 'search-panel')) {
			event.preventDefault();
			return;
		}
		if (event.key !== 'Enter' || event.target !== this.input) return;
		event.preventDefault();
		(event.shiftKey ? findPrevious : findNext)(this.view);
	}

	private commit(moveToMatch: boolean): void {
		const anchor = this.view.state.selection.main.from;
		const query = new SearchQuery({
			search: this.input.value,
			caseSensitive: this.caseButton.getAttribute('aria-pressed') === 'true',
			wholeWord: this.wordButton.getAttribute('aria-pressed') === 'true',
			literal: true,
		});
		if (query.eq(this.query)) return;
		this.query = query;
		this.matches = searchMatches(this.view, query);
		const matchIndex = moveToMatch ? matchIndexAtOrAfter(this.matches, anchor) : -1;
		const match = matchIndex >= 0 ? this.matches[matchIndex] : null;
		if (match) {
			const selection = EditorSelection.single(match.from, match.to);
			this.view.dispatch({
				selection,
				effects: [setSearchQuery.of(query), EditorView.scrollIntoView(selection.main, { y: 'center' })],
				userEvent: 'select.search',
			});
		} else {
			this.view.dispatch({ effects: setSearchQuery.of(query) });
		}
		this.syncControls();
	}

	private syncControls(): void {
		for (const [button, active] of [
			[this.caseButton, this.query.caseSensitive],
			[this.wordButton, this.query.wholeWord],
		] as const) {
			button.setAttribute('aria-pressed', String(active));
			button.classList.toggle('active', active);
		}
	}

	private paintCount(): void {
		if (!this.query.search) {
			this.setNavigationDisabled(true);
			this.count.textContent = '0 / 0';
			this.count.setAttribute('aria-label', this.copy.empty);
			return;
		}
		if (!this.matches.length) {
			this.setNavigationDisabled(true);
			this.count.textContent = this.copy.noResults;
			this.count.setAttribute('aria-label', this.copy.noResults);
			return;
		}
		this.setNavigationDisabled(false);
		const selection = this.view.state.selection.main;
		const current = matchIndexAtOrAfter(this.matches, selection.from) + 1;
		this.count.textContent = this.copy.result(current, this.matches.length);
		this.count.setAttribute('aria-label', this.copy.status(current, this.matches.length));
	}

	private setNavigationDisabled(disabled: boolean): void {
		this.previousButton.disabled = disabled;
		this.nextButton.disabled = disabled;
	}

	private resolveTrigger(): HTMLButtonElement | null {
		const editor = this.view.dom.closest<HTMLElement>('[data-note-editor-id]');
		if (!editor) return null;
		const triggers = [...editor.querySelectorAll<HTMLButtonElement>('[data-note-find]')];
		return triggers.find((trigger) => trigger.offsetParent !== null) ?? triggers[0] ?? null;
	}

	private isMobile(): boolean {
		return typeof matchMedia === 'function' && matchMedia(MOBILE_VIEWPORT_QUERY).matches;
	}

	private requestClose(restoreFocus = false): void {
		this.restoreFocus ||= restoreFocus;
		closeSearchPanel(this.view);
	}

	private mountDropdown(): void {
		this.form.classList.add('note-content-search-dropdown');
		document.body.append(this.form);
		const place = () => {
			if (!this.trigger) return;
			const rect = this.trigger.getBoundingClientRect();
			const viewport = window.visualViewport;
			const viewportLeft = viewport?.offsetLeft ?? 0;
			const viewportTop = viewport?.offsetTop ?? 0;
			const viewportWidth = viewport?.width ?? window.innerWidth;
			const viewportHeight = viewport?.height ?? window.innerHeight;
			const rootStyle = getComputedStyle(document.documentElement);
			const inset = (property: string) => Number.parseFloat(rootStyle.getPropertyValue(property)) || 0;
			const leftEdge = viewportLeft + inset('--safe-area-left') + 8;
			const rightEdge = viewportLeft + viewportWidth - inset('--safe-area-right') - 8;
			const topEdge = viewportTop + inset('--safe-area-top') + 8;
			const bottomEdge = viewportTop + viewportHeight - inset('--safe-area-bottom') - 8;
			const width = Math.min(390, Math.max(280, rightEdge - leftEdge));
			this.form.style.width = `${width}px`;
			this.form.style.left = `${Math.max(leftEdge, Math.min(rect.right - width, rightEdge - width))}px`;
			const renderedHeight = Math.min(this.form.scrollHeight || 96, Math.max(0, bottomEdge - topEdge));
			const top = bottomEdge - rect.bottom >= renderedHeight ? rect.bottom + 6 : rect.top - renderedHeight - 6;
			this.form.style.top = `${Math.max(topEdge, Math.min(top, bottomEdge - renderedHeight))}px`;
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (target instanceof Node && !this.form.contains(target) && !this.trigger?.contains(target))
				this.requestClose(false);
		};
		const onFocusIn = (event: FocusEvent) => {
			const target = event.target;
			if (target instanceof Node && !this.form.contains(target) && !this.trigger?.contains(target))
				this.requestClose(false);
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		document.addEventListener('focusin', onFocusIn, true);
		window.addEventListener('resize', place);
		window.addEventListener('scroll', place, true);
		window.visualViewport?.addEventListener('resize', place);
		window.visualViewport?.addEventListener('scroll', place);
		this.cleanup.push(
			() => document.removeEventListener('pointerdown', onPointerDown, true),
			() => document.removeEventListener('focusin', onFocusIn, true),
			() => window.removeEventListener('resize', place),
			() => window.removeEventListener('scroll', place, true),
			() => window.visualViewport?.removeEventListener('resize', place),
			() => window.visualViewport?.removeEventListener('scroll', place),
		);
		place();
	}

	private mountPopup(): void {
		const popup = document.createElement('dialog');
		popup.className = 'ui-modal ui-modal--small note-search-popup';
		popup.setAttribute('aria-label', this.copy.label);
		this.form.classList.add('note-search-popup-panel');
		popup.append(this.form);
		document.body.append(popup);
		const onCancel = (event: Event) => {
			event.preventDefault();
			this.requestClose(true);
		};
		const onBackdrop = (event: MouseEvent) => {
			if (event.target === popup) this.requestClose(true);
		};
		popup.addEventListener('cancel', onCancel);
		popup.addEventListener('click', onBackdrop);
		this.cleanup.push(
			() => popup.removeEventListener('cancel', onCancel),
			() => popup.removeEventListener('click', onBackdrop),
		);
		this.popup = popup;
		if (typeof popup.showModal === 'function') popup.showModal();
		else popup.setAttribute('open', '');
	}
}

const noteSearchKeymap = [
	{ key: 'Mod-f', run: openSearchPanel, scope: 'editor search-panel' },
	{ key: 'F3', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
	{ key: 'Mod-g', run: findNext, shift: findPrevious, scope: 'editor search-panel', preventDefault: true },
	{ key: 'Escape', run: closeSearchPanel, scope: 'editor search-panel' },
];

export function markdownSearchExtensions(locale: SearchLocale): Extension {
	return [
		search({
			top: true,
			literal: true,
			createPanel: (view) => new NoteSearchPanel(view, locale),
		}),
		keymap.of(noteSearchKeymap),
	];
}

export function openMarkdownSearch(view: EditorView): boolean {
	return openSearchPanel(view);
}
