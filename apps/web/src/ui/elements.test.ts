/** @vitest-environment jsdom */

import { expect, it } from 'vitest';
import { createButtonElement, createInputElement } from './elements';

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
