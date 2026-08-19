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

type SearchLocale = 'zh' | 'en';
type SearchMatch = { from: number; to: number };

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
	const button = document.createElement('button');
	button.type = 'button';
	button.className = `note-search-action ${className}`.trim();
	button.title = label;
	button.setAttribute('aria-label', label);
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
	private readonly input: HTMLInputElement;
	private readonly count: HTMLElement;
	private readonly previousButton: HTMLButtonElement;
	private readonly nextButton: HTMLButtonElement;
	private readonly caseButton: HTMLButtonElement;
	private readonly wordButton: HTMLButtonElement;
	private readonly copy: SearchCopy;

	constructor(
		private readonly view: EditorView,
		locale: SearchLocale,
	) {
		this.copy = SEARCH_COPY[locale];
		this.query = getSearchQuery(view.state);
		this.matches = searchMatches(view, this.query);

		const form = document.createElement('form');
		form.className = 'note-search-panel';
		form.setAttribute('role', 'search');
		form.setAttribute('aria-label', this.copy.label);
		form.addEventListener('submit', (event) => event.preventDefault());
		form.addEventListener('keydown', (event) => this.keydown(event));

		const field = document.createElement('label');
		field.className = 'note-search-field';
		const hiddenLabel = document.createElement('span');
		hiddenLabel.className = 'visually-hidden';
		hiddenLabel.textContent = this.copy.label;
		this.input = document.createElement('input');
		this.input.type = 'search';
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
		close.addEventListener('click', () => closeSearchPanel(this.view));

		const controls = document.createElement('div');
		controls.className = 'note-search-controls';
		controls.append(this.previousButton, this.nextButton, this.caseButton, this.wordButton, close);
		form.append(field, this.count, controls);
		this.dom = form;
		this.syncControls();
		this.paintCount();
	}

	mount(): void {
		this.input.focus();
		this.input.select();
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
