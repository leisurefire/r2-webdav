import { outlineMessages } from '../i18n/outline';
import type { EditorView } from '@codemirror/view';
import type { PositionedMarkdownHeading } from '../editor/markdownLiveHeadings';
import { showEditorHighlight } from '../editor/editorHighlights';
import { createButtonElement } from '../ui/elements';

export interface NoteOutlineOptions {
	outline: HTMLElement;
	compose: HTMLElement;
	view: EditorView;
	locale: 'en' | 'zh';
	scrollToHeading: (id: string) => void;
}

export interface NoteOutlineHandle {
	update: (headings: PositionedMarkdownHeading[]) => void;
	destroy: () => void;
}

function centerInScrollable(container: HTMLElement, target: HTMLElement | null | undefined): void {
	if (!target || container.scrollHeight <= container.clientHeight + 1) return;
	const containerRect = container.getBoundingClientRect();
	const targetRect = target.getBoundingClientRect();
	const top =
		container.scrollTop + (targetRect.top - containerRect.top) - (container.clientHeight - targetRect.height) / 2;
	container.scrollTop = Math.max(0, Math.min(top, container.scrollHeight - container.clientHeight));
}

export function mountNoteOutline(options: NoteOutlineOptions): NoteOutlineHandle {
	const { outline, compose, view } = options;
	const scroller = view.scrollDOM;
	let bindings: AbortController | null = null;
	let settleTimer: number | null = null;

	const destroyBindings = () => {
		bindings?.abort();
		bindings = null;
		if (settleTimer !== null) window.clearTimeout(settleTimer);
		settleTimer = null;
	};

	let anchors: PositionedMarkdownHeading[] | undefined;
	let refreshActive = () => {};
	const update = (headings: PositionedMarkdownHeading[]) => {
		const previous = anchors;
		anchors = headings;
		// Text edits move anchors, but usually leave the labels and navigation DOM intact.
		if (
			previous &&
			previous.length === headings.length &&
			previous.every((item, index) => {
				const next = headings[index];
				return next.id === item.id && next.text === item.text && next.level === item.level;
			})
		) {
			refreshActive();
			return;
		}
		refreshActive = () => {};
		destroyBindings();
		const hasOutline = headings.length > 0;
		compose.classList.toggle('has-outline', hasOutline);
		outline.classList.toggle('empty', !hasOutline);
		compose.classList.remove('outline-collapsed');
		outline.classList.remove('collapsed', 'open');
		if (!hasOutline) {
			outline.replaceChildren();
			return;
		}

		bindings = new AbortController();
		const signal = bindings.signal;
		const rail = document.createElement('div');
		rail.className = 'note-outline-rail';
		rail.setAttribute('role', 'navigation');
		rail.setAttribute('aria-label', outlineMessages(options.locale)('positions'));
		const panel = document.createElement('div');
		panel.className = 'note-outline-panel';
		panel.setAttribute('role', 'menu');
		const markButtons: HTMLButtonElement[] = [];
		const itemButtons: HTMLButtonElement[] = [];
		let lastActiveId: string | null = null;
		let pinnedId: string | null = null;
		let programmaticTop = 0;
		let scrollSettled = true;

		const setActive = (activeId: string | null) => {
			if (activeId === lastActiveId) return;
			for (const button of markButtons) button.classList.toggle('active', button.dataset.headingId === activeId);
			for (const button of itemButtons) button.classList.toggle('active', button.dataset.headingId === activeId);
			lastActiveId = activeId;
			centerInScrollable(
				rail,
				markButtons.find((button) => button.dataset.headingId === activeId),
			);
			centerInScrollable(
				panel,
				itemButtons.find((button) => button.dataset.headingId === activeId),
			);
		};
		refreshActive = () => {
			if (!anchors?.length) return setActive(null);
			if (pinnedId !== null) return setActive(pinnedId);
			const viewportTop = scroller.scrollTop + 36;
			let low = 0;
			let high = anchors.length;
			while (low + 1 < high) {
				const middle = (low + high) >>> 1;
				if (view.lineBlockAt(anchors[middle].from).top <= viewportTop) low = middle;
				else high = middle;
			}
			setActive(anchors[low].id);
		};
		const pinSection = (id: string) => {
			pinnedId = id;
			programmaticTop = scroller.scrollTop;
			scrollSettled = false;
			if (settleTimer !== null) window.clearTimeout(settleTimer);
			settleTimer = window.setTimeout(() => {
				scrollSettled = true;
			}, 140);
		};
		const activate = (id: string, button: HTMLButtonElement, closePanel: boolean) => {
			options.scrollToHeading(id);
			pinSection(id);
			const from = anchors?.find((item) => item.id === id)?.from;
			if (from !== undefined) {
				const line = view.state.doc.lineAt(from);
				showEditorHighlight(view, line.from, line.to, 'transient');
			}
			button.classList.remove('section-pulse');
			void button.offsetWidth;
			button.classList.add('section-pulse');
			outline.classList.toggle('open', !closePanel && matchMedia('(hover: none)').matches);
			refreshActive();
		};

		for (const heading of headings) {
			const mark = createButtonElement({ className: 'note-outline-mark' });
			mark.dataset.headingId = heading.id;
			mark.style.setProperty('--outline-level', String(heading.level));
			mark.title = heading.text;
			mark.setAttribute('aria-label', heading.text);
			mark.addEventListener(
				'click',
				(event) => {
					event.stopPropagation();
					activate(heading.id, mark, false);
				},
				{ signal },
			);
			markButtons.push(mark);
			rail.append(mark);

			const item = createButtonElement({ className: 'note-outline-item' });
			item.dataset.headingId = heading.id;
			item.style.setProperty('--outline-level', String(heading.level));
			item.setAttribute('role', 'menuitem');
			const label = document.createElement('span');
			label.textContent = heading.text;
			item.append(label);
			item.addEventListener(
				'click',
				(event) => {
					event.stopPropagation();
					activate(heading.id, item, true);
				},
				{ signal },
			);
			itemButtons.push(item);
			panel.append(item);
		}
		outline.replaceChildren(rail, panel);

		const syncOutlineScroll = () => {
			centerInScrollable(
				rail,
				markButtons.find((button) => button.classList.contains('active')),
			);
			centerInScrollable(
				panel,
				itemButtons.find((button) => button.classList.contains('active')),
			);
		};
		const openPanel = () => {
			outline.classList.add('open');
			requestAnimationFrame(syncOutlineScroll);
		};
		outline.addEventListener('mouseenter', openPanel, { signal });
		outline.addEventListener(
			'mouseleave',
			() => {
				if (!matchMedia('(hover: none)').matches) outline.classList.remove('open');
			},
			{ signal },
		);
		rail.addEventListener('focusin', openPanel, { signal });
		panel.addEventListener(
			'focusout',
			() => {
				if (!outline.matches(':hover') && !outline.contains(document.activeElement)) outline.classList.remove('open');
			},
			{ signal },
		);
		rail.addEventListener(
			'click',
			(event) => {
				if (!(event.target instanceof Element) || event.target.closest('.note-outline-mark')) return;
				if (matchMedia('(hover: none)').matches) outline.classList.toggle('open');
			},
			{ signal },
		);

		const onScroll = () => {
			if (pinnedId !== null && scroller.scrollTop !== programmaticTop) {
				if (scrollSettled) pinnedId = null;
				else {
					programmaticTop = scroller.scrollTop;
					if (settleTimer !== null) window.clearTimeout(settleTimer);
					settleTimer = window.setTimeout(() => {
						scrollSettled = true;
					}, 140);
				}
			}
			refreshActive();
		};
		const releasePinnedSection = () => {
			if (pinnedId === null) return;
			pinnedId = null;
			refreshActive();
		};
		scroller.addEventListener('scroll', onScroll, { passive: true, signal });
		scroller.addEventListener('wheel', releasePinnedSection, { passive: true, signal });
		scroller.addEventListener('touchmove', releasePinnedSection, { passive: true, signal });
		document.addEventListener(
			'pointerdown',
			(event) => {
				if (event.target instanceof Node && !outline.contains(event.target)) outline.classList.remove('open');
			},
			{ signal },
		);
		refreshActive();
	};

	return {
		update,
		destroy: () => {
			destroyBindings();
			outline.replaceChildren();
			compose.classList.remove('has-outline');
		},
	};
}
