/** @vitest-environment jsdom */

import { ChevronRight, createElement } from 'lucide';
import { expect, it } from 'vitest';
import { setControlsBusy, withControlsBusy } from './controls';

it('replaces the rendered action icon with a loader and restores the same nodes after nested operations', () => {
	const control = document.createElement('button');
	const label = document.createElement('span');
	label.textContent = 'Continue';
	const icon = createElement(ChevronRight);
	control.append(label, icon);
	setControlsBusy([control], true);
	const spinner = control.querySelector('svg')!;
	expect(spinner.getAttribute('fill')).toBe('currentColor');
	expect(spinner.querySelectorAll('rect')).toHaveLength(8);
	expect(spinner.classList.contains('control-spinner')).toBe(true);
	expect(spinner.getAttribute('aria-hidden')).toBe('true');
	expect(control.firstChild).toBe(label);
	expect(control.lastChild).toBe(spinner);
	expect(control.disabled).toBe(true);
	expect(control.getAttribute('aria-busy')).toBe('true');
	setControlsBusy([control], true);
	setControlsBusy([control], false);
	expect(control.querySelectorAll('.control-spinner')).toHaveLength(1);
	expect(control.disabled).toBe(true);
	setControlsBusy([control], false);
	expect([...control.childNodes]).toEqual([label, icon]);
	expect(control.disabled).toBe(false);
	expect(control.hasAttribute('aria-busy')).toBe(false);
});

it('handles nested icon placeholders without changing the trailing icon or label', () => {
	const control = document.createElement('button');
	control.innerHTML = '<span><i data-lucide="laptop"></i></span><strong>Explore</strong><svg></svg>';
	const markup = control.innerHTML;
	const trailingIcon = control.lastChild;
	setControlsBusy([control], true);
	expect(control.firstElementChild?.querySelector('.control-spinner')).not.toBeNull();
	expect(control.lastChild).toBe(trailingIcon);
	expect(control.textContent).toBe('Explore');
	setControlsBusy([control], false);
	expect(control.innerHTML).toBe(markup);
});

it('cleans up an iconless control on failure and preserves its initial disabled state', async () => {
	const control = document.createElement('button');
	control.textContent = 'Refresh';
	control.disabled = true;
	await expect(
		withControlsBusy([control], async () => {
			expect(control.querySelector('.control-spinner')).not.toBeNull();
			throw new Error('Failed');
		}),
	).rejects.toThrow('Failed');
	expect(control.innerHTML).toBe('Refresh');
	expect(control.disabled).toBe(true);
	expect(control.classList.contains('is-syncing')).toBe(false);
	expect(control.hasAttribute('aria-busy')).toBe(false);
});
