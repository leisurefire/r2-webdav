/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { enhanceCollectionTrees } from './tree';

describe('collection tree keyboard model', () => {
	afterEach(() => {
		document.body.replaceChildren();
		vi.unstubAllGlobals();
	});

	it('exposes nested groups and skips a branch while it is collapsing', () => {
		vi.stubGlobal('getComputedStyle', () => ({ display: 'grid', visibility: 'visible' }));
		HTMLElement.prototype.scrollIntoView = vi.fn();
		document.body.innerHTML = `<div class="notes-tree">
			<div class="note-tree-node expanded">
				<button class="collection-tree-row">Parent</button>
				<div class="notes-tree-children is-collapsing"><button class="note-card-open">Child</button></div>
			</div>
			<div class="note-tree-node"><button class="collection-tree-row">Sibling</button></div>
		</div>`;

		enhanceCollectionTrees();
		const rows = [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')];
		rows[0].focus();
		rows[0].dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));

		expect(document.querySelector('.notes-tree')?.getAttribute('role')).toBe('tree');
		expect(document.querySelector('.notes-tree-children')?.getAttribute('role')).toBe('group');
		expect(document.querySelector('.note-tree-node')?.getAttribute('role')).toBe('none');
		expect(document.activeElement?.textContent).toBe('Sibling');
	});
});
