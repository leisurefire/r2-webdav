import { classNames, isSafeMarkupAttribute, type MarkupAttributeValue } from './markup';

export interface ElementOptions {
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

function applyAttributes(element: HTMLElement, attributes: Record<string, MarkupAttributeValue> = {}): void {
	for (const [name, value] of Object.entries(attributes)) {
		if (!isSafeMarkupAttribute(name) || value == null || (value === false && !name.startsWith('aria-'))) continue;
		if (value === true && !name.startsWith('aria-')) element.setAttribute(name, '');
		else element.setAttribute(name, String(value));
	}
}

export interface ButtonElementOptions extends ElementOptions {
	type?: 'button' | 'submit' | 'reset';
	title?: string;
	label?: string;
}

/** Create an imperative command with the same Light DOM contract as controlButtonMarkup. */
export function createButtonElement(options: ButtonElementOptions = {}): HTMLButtonElement {
	const button = document.createElement('button');
	button.type = options.type ?? 'button';
	button.className = classNames('ui-control', options.className);
	if (options.title) button.title = options.title;
	if (options.label) button.setAttribute('aria-label', options.label);
	applyAttributes(button, options.attributes);
	return button;
}

export interface InputElementOptions extends ElementOptions {
	type?: string;
}

export function createInputElement(options: InputElementOptions = {}): HTMLInputElement {
	const input = document.createElement('input');
	if (options.type) input.type = options.type;
	input.className = classNames('ui-input', options.className);
	applyAttributes(input, options.attributes);
	return input;
}
