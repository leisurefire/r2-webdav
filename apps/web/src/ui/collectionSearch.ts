import { workspaceText } from '../i18n/workspace';
import { html, iconMarkup, inputMarkup } from './markup';

export function collectionSearchMarkup(scope: 'files' | 'links', label: string, value: string): string {
	return `<label class="collection-search"><span class="visually-hidden">${html(label)}</span>${iconMarkup('search')}${inputMarkup(
		{
			type: 'search',
			className: 'input',
			value,
			attributes: {
				[`data-${scope}-search`]: true,
				'data-command-id': `${scope}.search`,
				placeholder: workspaceText('search'),
				autocomplete: 'off',
				spellcheck: false,
			},
		},
	)}</label>`;
}

interface SearchState {
	location: object;
	composing: boolean;
	repaint?: () => void;
}
const states = new WeakMap<HTMLInputElement, SearchState>();

/** A folder/page state object is replaced on navigation, import and session reset. */
export function prepareCollectionPaint(
	root: HTMLElement,
	sidebar: HTMLElement | null,
	location: object,
	repaint: () => void,
): (() => void) | null {
	const previous = root.querySelector<HTMLInputElement>('.collection-search input');
	const state = previous && states.get(previous);
	if (!previous || state?.location !== location) return () => {};
	if (state.composing) {
		// Keep the native input attached while the IME owns its composition.
		state.repaint = repaint;
		return null;
	}
	const scroll = root.querySelector('.file-browser-body')?.scrollTop ?? 0;
	const tree = sidebar?.querySelector('.notes-tree')?.scrollTop ?? 0;
	const selected =
		document.activeElement === previous
			? {
					value: previous.value,
					start: previous.selectionStart,
					end: previous.selectionEnd,
					direction: previous.selectionDirection,
					left: previous.scrollLeft,
				}
			: null;
	return () => {
		const browser = root.querySelector('.file-browser-body');
		const folders = sidebar?.querySelector('.notes-tree');
		if (browser && scroll) browser.scrollTop = scroll;
		if (folders && tree) folders.scrollTop = tree;
		if (!selected || document.activeElement !== document.body) return;
		const input = root.querySelector<HTMLInputElement>('.collection-search input');
		if (input && input.value === selected.value) {
			input.focus({ preventScroll: true });
			input.setSelectionRange(selected.start, selected.end, selected.direction ?? undefined);
			input.scrollLeft = selected.left;
		}
	};
}

export function bindCollectionSearch(root: HTMLElement, location: object, change: (query: string) => void): void {
	const input = root.querySelector<HTMLInputElement>('.collection-search input');
	if (!input) return;
	const state: SearchState = { location, composing: false };
	states.set(input, state);
	let last = input.value;
	const update = () => {
		if (last === input.value) return;
		last = input.value;
		change(last);
	};
	input.addEventListener('compositionstart', () => {
		state.composing = true;
	});
	input.addEventListener('input', (event) => {
		if (!state.composing && !(event instanceof InputEvent && event.isComposing)) update();
	});
	input.addEventListener('compositionend', () => {
		state.composing = false;
		if (!input.isConnected) return;
		update();
		const repaint = state.repaint;
		state.repaint = undefined;
		repaint?.();
	});
	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape' || state.composing || event.isComposing || !input.value) return;
		event.preventDefault();
		event.stopPropagation();
		input.value = '';
		update();
	});
}
