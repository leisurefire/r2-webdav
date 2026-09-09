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
				placeholder: `${label}…`,
				autocomplete: 'off',
				spellcheck: false,
			},
		},
	)}</label>`;
}

export function bindCollectionSearch(root: HTMLElement, change: (query: string) => void): void {
	const input = root.querySelector<HTMLInputElement>('.collection-search input');
	if (!input) return;
	input.addEventListener('input', () => change(input.value));
	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape' || event.isComposing || !input.value) return;
		event.preventDefault();
		event.stopPropagation();
		input.value = '';
		change('');
	});
}
