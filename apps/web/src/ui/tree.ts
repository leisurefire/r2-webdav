const enhancedTrees = new WeakSet<HTMLElement>();

function visibleRows(tree: HTMLElement): HTMLElement[] {
	return [...tree.querySelectorAll<HTMLElement>('.collection-tree-row, .note-card-open')].filter(
		(row) => row.offsetParent !== null || getComputedStyle(row).display !== 'none',
	);
}

/** Apply one predictable keyboard and ARIA model to files, notes, and bookmark trees. */
export function enhanceCollectionTrees(root: ParentNode = document): void {
	root.querySelectorAll<HTMLElement>('.notes-tree').forEach((tree) => {
		tree.setAttribute('role', 'tree');
		tree.querySelectorAll<HTMLElement>('.collection-tree-row, .note-card-open').forEach((row, index) => {
			row.setAttribute('role', 'treeitem');
			const host = row.closest<HTMLElement>('.note-tree-node');
			const depth = Number(host?.style.getPropertyValue('--tree-depth') || 0);
			row.setAttribute('aria-level', String(depth + 1));
			const hasChildren =
				row.dataset.bookmarkHasChildren === 'true' ||
				Boolean(host?.querySelector(':scope > .notes-tree-children')) ||
				row.hasAttribute('data-file-tree-path') ||
				row.hasAttribute('data-note-folder-filter') ||
				row.hasAttribute('data-note-archived');
			if (hasChildren) row.setAttribute('aria-expanded', String(host?.classList.contains('expanded') ?? false));
			row.tabIndex =
				index === 0 && !tree.querySelector('.collection-tree-row[tabindex="0"], .note-card-open[tabindex="0"]')
					? 0
					: -1;
		});
		if (enhancedTrees.has(tree)) return;
		enhancedTrees.add(tree);
		tree.addEventListener('focusin', (event) => {
			const row = (event.target as Element | null)?.closest<HTMLElement>('.collection-tree-row, .note-card-open');
			if (!row) return;
			tree
				.querySelectorAll<HTMLElement>('.collection-tree-row, .note-card-open')
				.forEach((item) => (item.tabIndex = item === row ? 0 : -1));
		});
		tree.addEventListener('keydown', (event) => {
			const row = (event.target as Element | null)?.closest<HTMLElement>('.collection-tree-row, .note-card-open');
			if (!row) return;
			const rows = visibleRows(tree);
			const index = rows.indexOf(row);
			const focus = (next: HTMLElement | null | undefined) => {
				if (!next) return;
				event.preventDefault();
				next.focus();
				next.scrollIntoView({ block: 'nearest' });
			};
			if (event.key === 'ArrowDown') focus(rows[index + 1] ?? rows[0]);
			else if (event.key === 'ArrowUp') focus(rows[index - 1] ?? rows.at(-1));
			else if (event.key === 'Home') focus(rows[0]);
			else if (event.key === 'End') focus(rows.at(-1));
			else if (event.key === 'ArrowRight') {
				if (row.getAttribute('aria-expanded') === 'false') {
					event.preventDefault();
					row.click();
				} else focus(rows[index + 1]);
			} else if (event.key === 'ArrowLeft') {
				if (row.getAttribute('aria-expanded') === 'true') {
					event.preventDefault();
					row.click();
				} else {
					const parent = row
						.closest('.notes-tree-children')
						?.parentElement?.querySelector<HTMLElement>(':scope > .collection-tree-row');
					focus(parent);
				}
			}
		});
	});
}
