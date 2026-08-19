/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it('marks the current breadcrumb and exposes determinate upload progress', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	document.body.innerHTML = '<div id="app"></div>';
	const { breadcrumbMarkup, uploadStatusMarkup } = await import('./files');
	const container = document.createElement('div');
	container.innerHTML = `${breadcrumbMarkup('Documents/Reports')}${uploadStatusMarkup({
		targetPath: 'Documents',
		names: ['a.txt', 'b.txt'],
		progress: [1, 0.5],
		finished: 1,
		errors: [],
	})}`;

	expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Reports');
	expect(container.querySelector('.crumb-separator')?.getAttribute('aria-hidden')).toBe('true');
	const progress = container.querySelector('[role="progressbar"]');
	expect(progress?.getAttribute('aria-valuenow')).toBe('75');
	expect(progress?.getAttribute('aria-valuemax')).toBe('100');
});
