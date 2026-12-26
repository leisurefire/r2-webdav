import DOMPurify from 'dompurify';

const tags = [
	'#text',
	'div',
	'span',
	'button',
	'input',
	'strong',
	'small',
	'time',
	'kbd',
	'p',
	'svg',
	'path',
	'circle',
	'rect',
	'line',
	'polyline',
	'polygon',
	'ellipse',
	'g',
	'title',
	'desc',
];
const attributes = [
	'class',
	'role',
	'title',
	'type',
	'value',
	'placeholder',
	'disabled',
	'hidden',
	'tabindex',
	'autocomplete',
	'spellcheck',
	'aria-label',
	'aria-hidden',
	'aria-disabled',
	'aria-checked',
	'aria-selected',
	'aria-pressed',
	'aria-orientation',
	'data-popup-action',
	'data-search-text',
	'data-group',
	'style',
	'viewBox',
	'width',
	'height',
	'd',
	'x',
	'y',
	'x1',
	'y1',
	'x2',
	'y2',
	'cx',
	'cy',
	'r',
	'rx',
	'ry',
	'points',
	'fill',
	'stroke',
	'stroke-width',
	'stroke-linecap',
	'stroke-linejoin',
	'fill-rule',
	'clip-rule',
	'opacity',
	'transform',
];
const providerLogo =
	/^url\(["']?\/ai-providers\/(?:openai|anthropic|claude|google|gemini|deepseek|xai|meta|mistral|qwen|cohere|perplexity|microsoft|amazon|zhipu|minimax|moonshot|kimi|yi|baichuan)\.svg["']?\)$/;

/** Popup documents only receive presentation markup, never scripts, links or owner business attributes. */
export function sanitizeMenuMarkup(markup: string): DocumentFragment {
	const fragment = DOMPurify.sanitize(markup, {
		RETURN_DOM_FRAGMENT: true,
		ALLOWED_TAGS: tags,
		ALLOWED_ATTR: attributes,
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
		KEEP_CONTENT: false,
	});
	if (!fragment) return document.createDocumentFragment();
	for (const element of fragment.querySelectorAll<HTMLElement>('*')) {
		const logo = element.style?.getPropertyValue('--ai-provider-logo').trim();
		element.removeAttribute('style');
		if (logo && element.classList.contains('ai-provider-logo') && providerLogo.test(logo))
			element.style.setProperty('--ai-provider-logo', logo);
		const action = element.getAttribute('data-popup-action');
		if (action !== null && (!/^[1-9]\d{0,3}$/.test(action) || Number(action) > 2048))
			element.removeAttribute('data-popup-action');
		if (element instanceof HTMLButtonElement) element.type = 'button';
		if (element instanceof HTMLInputElement) {
			if (element.type !== 'search' || !element.classList.contains('custom-select-search-input')) element.remove();
			else {
				element.autocomplete = 'off';
				element.spellcheck = false;
			}
		}
		// SVG presentation attributes cannot contain resource URLs either.
		for (const name of ['fill', 'stroke', 'filter', 'clip-path', 'mask']) {
			if (/url\s*\(/i.test(element.getAttribute(name) ?? '')) element.removeAttribute(name);
		}
	}
	return fragment;
}

export function menuMarkupString(element: HTMLElement): string {
	const holder = document.createElement('div');
	holder.append(sanitizeMenuMarkup(element.outerHTML));
	return holder.innerHTML;
}
