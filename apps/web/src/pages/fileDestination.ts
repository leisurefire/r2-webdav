import type { FileEntry, FileListing } from '@r2-webdav/shared-types';
import { filesText } from '../i18n/files';
import { workspaceText } from '../i18n/workspace';
import { errorMessage, loadingMarkup } from '../shell';
import { registerSessionDataReset } from '../sessionLifecycle';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { paintIcons } from '../ui/icons';
import {
	buttonMarkup,
	controlButtonMarkup,
	dialogActionsMarkup,
	emptyStateMarkup,
	html,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
} from '../ui/markup';
import { bindPagination, listPage, paginationMarkup } from '../ui/pagination';
import { sortedFileEntries } from './fileView';

const parent = (path: string) => path.split('/').slice(0, -1).join('/');

function folderTrail(path: string): string {
	const parts = path ? path.split('/') : [];
	return [filesText('root'), ...parts]
		.map((name, i) =>
			controlButtonMarkup({
				content: html(name),
				className: 'crumb',
				title: name,
				attributes: {
					'data-destination-path': parts.slice(0, i).join('/'),
					'aria-current': i === parts.length ? 'page' : undefined,
				},
			}),
		)
		.join(iconMarkup('chevron-right'));
}

/** Traverse only folders the user opens. The confirmation is tied to the last completed read. */
export function chooseFileDestination(
	entry: FileEntry,
	list: (path: string) => Promise<FileListing | null>,
	validPath: (path: string) => boolean,
): Promise<string | null> {
	return new Promise((resolve) => {
		const origin = parent(entry.path);
		const dialog = createModalDialog('medium', 'file-destination');
		dialog.setAttribute('aria-labelledby', 'file-move-title');
		dialog.innerHTML = `<div class="dialog-body">
			<h2 id="file-move-title">${html(filesText('moveTitle', { name: entry.name }))}</h2>
			<div class="destination-head">
				${iconButtonMarkup({ icon: 'arrow-up', label: filesText('parent'), attributes: { 'data-destination-up': true } })}
				<nav class="breadcrumbs" aria-label="${html(workspaceText('destination'))}"></nav>
			</div>
			${inputMarkup({ type: 'search', className: 'input destination-filter', attributes: { placeholder: filesText('filterFolders'), 'aria-label': filesText('filterFolders'), autocomplete: 'off', hidden: true } })}
			<div class="destination-list" tabindex="-1" role="region" aria-label="${html(filesText('folder'))}"></div>
			<div class="destination-pages"></div>
			<p class="destination-status" role="status" id="file-move-status"></p>
			${dialogActionsMarkup([buttonMarkup({ label: workspaceText('cancel'), attributes: { 'data-destination-cancel': true } }), buttonMarkup({ label: filesText('moveHere'), tone: 'primary', attributes: { 'data-destination-confirm': true, disabled: true, 'aria-describedby': 'file-move-status' } })])}
		</div>`;
		const up = dialog.querySelector<HTMLButtonElement>('[data-destination-up]')!;
		const confirm = dialog.querySelector<HTMLButtonElement>('[data-destination-confirm]')!;
		const status = dialog.querySelector<HTMLElement>('.destination-status')!;
		const trail = dialog.querySelector<HTMLElement>('.breadcrumbs')!;
		const body = dialog.querySelector<HTMLElement>('.destination-list')!;
		const pages = dialog.querySelector<HTMLElement>('.destination-pages')!;
		const filter = dialog.querySelector<HTMLInputElement>('.destination-filter')!;
		let path = origin;
		let revision = 0;
		let destination: string | null = null;
		let folders: FileEntry[] = [];
		let result: string | null = null;
		function render(index = 0): void {
			const query = filter.value.trim().toLocaleLowerCase();
			const items = query ? folders.filter((item) => item.name.toLocaleLowerCase().includes(query)) : folders;
			const page = listPage(items.length, index, 50);
			body.innerHTML = items.length
				? items
						.slice(page.start, page.end)
						.map((folder) =>
							controlButtonMarkup({
								content: `${iconMarkup('folder')}<span>${html(folder.name)}</span>${iconMarkup('chevron-right')}`,
								className: 'destination-folder',
								title: folder.name,
								attributes: { 'data-destination-path': folder.path },
							}),
						)
						.join('')
				: emptyStateMarkup(filesText(query ? 'noFolderMatches' : 'noFolders'), {
						icon: query ? 'search' : 'folder-open',
						compact: true,
					});
			paintIcons(body);
			body.scrollTop = 0;
			pages.innerHTML = paginationMarkup('destinations', page);
			bindPagination(pages, (_, next) => render(next));
		}

		async function open(next: string): Promise<void> {
			if (next === entry.path || next.startsWith(`${entry.path}/`)) return;
			const request = ++revision;
			path = next;
			destination = null;
			confirm.disabled = true;
			up.disabled = !path;
			status.textContent = '';
			filter.hidden = true;
			filter.value = '';
			folders = [];
			trail.innerHTML = folderTrail(path);
			paintIcons(trail);
			trail.scrollLeft = trail.scrollWidth;
			pages.replaceChildren();
			body.innerHTML = loadingMarkup(true);
			body.setAttribute('aria-busy', 'true');
			trail.querySelector<HTMLElement>('[aria-current]')?.focus({ preventScroll: true });
			try {
				const listing = await list(next);
				if (request !== revision || !dialog.open) return;
				if (!listing || listing.path !== next) throw new Error(filesText('loadFailed'));
				folders = sortedFileEntries(
					listing.entries.filter((item) => item.type === 'directory' && item.path !== entry.path),
					'name-asc',
				);
				filter.hidden = folders.length <= 10;
				const target = path ? `${path}/${entry.name}` : entry.name;
				if (path === origin) status.textContent = filesText('moveCurrent');
				else if (listing.entries.some((item) => item.name === entry.name))
					status.textContent = filesText('moveConflict');
				else if (!validPath(target)) status.textContent = filesText('moveLength');
				else {
					destination = target;
					confirm.disabled = false;
					status.textContent = `${workspaceText('destination')} · ${path || filesText('root')}`;
				}
				render();
			} catch (error) {
				if (request !== revision || !dialog.open) return;
				status.textContent = errorMessage(error);
				body.innerHTML = buttonMarkup({
					label: filesText('retry'),
					icon: 'refresh-cw',
					attributes: { 'data-destination-retry': true },
				});
				paintIcons(body);
			} finally {
				if (request === revision) body.removeAttribute('aria-busy');
			}
		}
		filter.addEventListener('input', () => render());
		dialog.addEventListener('keydown', (event) => {
			if (event.isComposing) return;
			if (event.key === 'Escape' && event.target === filter && filter.value) {
				event.preventDefault();
				filter.value = '';
				render();
			} else if (event.altKey && event.key === 'ArrowUp' && path) {
				event.preventDefault();
				void open(parent(path));
			}
		});
		dialog.addEventListener('click', (event) => {
			const button = event.target instanceof Element ? event.target.closest('button') : null;
			if (!button || button.disabled) return;
			if (button.hasAttribute('data-destination-cancel')) dialog.close();
			else if (button === confirm && destination) {
				result = destination;
				dialog.close();
			} else if (button === up) void open(parent(path));
			else if (button.hasAttribute('data-destination-retry')) void open(path);
			else if (button.dataset.destinationPath != null && button.dataset.destinationPath !== path)
				void open(button.dataset.destinationPath);
		});
		paintIcons(dialog);
		const stop = registerSessionDataReset(() => {
			result = null;
			dialog.close();
		});
		showModalDialog(dialog, {
			dismissOnBackdrop: true,
			onClose: () => {
				revision += 1;
				stop();
				resolve(result);
			},
		});
		void open(origin);
	});
}
