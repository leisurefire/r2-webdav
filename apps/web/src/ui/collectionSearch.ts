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

export function bindCollectionSearch(root: HTMLElement, change: (query: string) => void): void {
	const input = root.querySelector<HTMLInputElement>('.collection-search input');
	if (!input) return;
	let last = input.value;
	const update = () => {
		if (last === input.value) return;
		last = input.value;
		change(last);
	};
	input.addEventListener('input', (event) => {
		if (!(event instanceof InputEvent && event.isComposing)) update();
	});
	input.addEventListener('compositionend', update);
	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape' || event.isComposing || !input.value) return;
		event.preventDefault();
		event.stopPropagation();
		input.value = '';
		update();
	});
}
