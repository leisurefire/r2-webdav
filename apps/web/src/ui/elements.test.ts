/** @vitest-environment jsdom */

import { expect, it } from 'vitest';
import { createButtonElement, createInputElement } from './elements';
import { controlButtonMarkup } from './markup';

it('keeps false ARIA states and rejects event-handler attributes in both component renderers', () => {
	const attributes = {
		'aria-expanded': false,
		disabled: false,
		onclick: 'alert(1)',
		onFocus: 'alert(1)',
		srcdoc: '<script>bad()</script>',
	};
	const button = createButtonElement({ attributes });
	const container = document.createElement('div');
	container.innerHTML = controlButtonMarkup({ content: 'Open', attributes });
	for (const element of [button, container.firstElementChild!]) {
		expect(element.getAttribute('aria-expanded')).toBe('false');
		expect(element.hasAttribute('disabled')).toBe(false);
		expect(element.hasAttribute('onclick')).toBe(false);
		expect(element.hasAttribute('onfocus')).toBe(false);
		expect(element.hasAttribute('srcdoc')).toBe(false);
	}
});

it('creates imperative controls with the same native Light DOM roots', () => {
	const button = createButtonElement({
		className: 'note-outline-item',
		label: 'Section',
		attributes: { 'data-heading-id': 'intro' },
	});
	const input = createInputElement({ type: 'search', className: 'note-search-input' });

	expect(button).toBeInstanceOf(HTMLButtonElement);
	expect(button.type).toBe('button');
	expect(button.className).toBe('ui-control note-outline-item');
	expect(button.getAttribute('aria-label')).toBe('Section');
	expect(button.dataset.headingId).toBe('intro');
	expect(input).toBeInstanceOf(HTMLInputElement);
	expect(input.type).toBe('search');
	expect(input.className).toBe('ui-input note-search-input');
});
