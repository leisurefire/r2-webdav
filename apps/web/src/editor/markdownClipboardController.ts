import { Transaction, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { persistentContentHighlightEffect } from './editorHighlights';
import { normalizeClipboardText, prepareClipboardText, readClipboardText } from './markdownClipboard';

export type MarkdownClipboardOptions = {
	onImageTooLarge?: () => void;
	onImageReadError?: () => void;
};

type PendingImageRange = { from: number; to: number; empty: boolean };

const HTML_LINE_BREAK_ELEMENTS = new Set([
	'ADDRESS',
	'ARTICLE',
	'ASIDE',
	'BLOCKQUOTE',
	'DIV',
	'DL',
	'DT',
	'DD',
	'FIGCAPTION',
	'FIGURE',
	'FOOTER',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'HEADER',
	'LI',
	'MAIN',
	'NAV',
	'OL',
	'P',
	'PRE',
	'SECTION',
	'TABLE',
	'TR',
	'UL',
]);
const HTML_IGNORED_ELEMENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED']);
export const MAX_CLIPBOARD_HTML_CHARACTERS = 4 * 1024 * 1024;
export const MAX_CLIPBOARD_HTML_NODES = 100_000;
export const MAX_CLIPBOARD_TEXT_CHARACTERS = 4 * 1024 * 1024;
export const MAX_CLIPBOARD_HTML_DEPTH = 512;
const HTML_VOID_ELEMENTS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
]);
const HTML_AUTO_CLOSE_SAME = new Set(['p', 'li', 'dt', 'dd', 'tr', 'th', 'td', 'option']);

function clipboardHtmlDepthWithinLimit(html: string): boolean {
	const stack: string[] = [];
	const tags = /<\s*(\/?)\s*([A-Za-z][\w:-]*)\b[^>]*>/g;
	for (let match = tags.exec(html); match; match = tags.exec(html)) {
		const tag = match[2]!.toLocaleLowerCase();
		if (match[1]) {
			if (stack.at(-1) === tag) stack.pop();
			else {
				const opening = stack.lastIndexOf(tag);
				if (opening >= 0) stack.length = opening;
			}
			continue;
		}
		if (HTML_VOID_ELEMENTS.has(tag) || /\/\s*>$/.test(match[0])) continue;
		if (HTML_AUTO_CLOSE_SAME.has(tag) && stack.at(-1) === tag) stack.pop();
		if (stack.length >= MAX_CLIPBOARD_HTML_DEPTH) return false;
		stack.push(tag);
	}
	return true;
}

/** Extract text from an inert template without ever mounting attacker-controlled elements. */
export function htmlClipboardText(html: string): string {
	if (html.length > MAX_CLIPBOARD_HTML_CHARACTERS || !clipboardHtmlDepthWithinLimit(html)) return '';
	const template = document.createElement('template');
	template.innerHTML = html;
	let result = '';
	let visitedNodes = 0;
	const append = (value: string): boolean => {
		if (result.length + value.length > MAX_CLIPBOARD_TEXT_CHARACTERS) return false;
		result += value;
		return true;
	};
	const lineBreak = (): boolean => !result || result.endsWith('\n') || append('\n');
	type Work = { node: Node; closeBlock?: boolean };
	const work: Work[] = [...template.content.childNodes].reverse().map((node) => ({ node }));
	while (work.length) {
		const { node, closeBlock } = work.pop()!;
		if (closeBlock) {
			if (!lineBreak()) return '';
			continue;
		}
		visitedNodes += 1;
		if (visitedNodes > MAX_CLIPBOARD_HTML_NODES) return '';
		if (node.nodeType === Node.TEXT_NODE) {
			if (!append(node.textContent ?? '')) return '';
			continue;
		}
		if (node instanceof HTMLElement) {
			if (HTML_IGNORED_ELEMENTS.has(node.tagName)) continue;
			if (node.tagName === 'BR') {
				if (!lineBreak()) return '';
				continue;
			}
			const block = HTML_LINE_BREAK_ELEMENTS.has(node.tagName);
			if (block && !lineBreak()) return '';
			if (block) work.push({ node, closeBlock: true });
		}
		for (let index = node.childNodes.length - 1; index >= 0; index -= 1) work.push({ node: node.childNodes[index]! });
	}
	return normalizeClipboardText(result.replace(/\n+$/, ''));
}

export function markdownImageAlt(name: string): string {
	const normalized = (name || 'image')
		.replace(/[\r\n]+/g, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.trim()
		.slice(0, 255);
	return (normalized || 'image').replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]');
}

function clipboardText(event: ClipboardEvent): string {
	const data = event.clipboardData;
	if (!data) return '';
	const text = readClipboardText((type) => data.getData(type));
	if (text) return text;
	const html = data.getData('text/html');
	if (!html) return '';
	return htmlClipboardText(html);
}

class MarkdownClipboardController {
	private nextImagePasteId = 0;
	private readonly pendingRanges = new Map<number, PendingImageRange>();
	private readonly readers = new Map<number, FileReader>();

	constructor(
		private readonly view: EditorView,
		private readonly options: MarkdownClipboardOptions,
	) {}

	paste(event: ClipboardEvent): boolean {
		if ((event.target as HTMLElement | null)?.closest('.cm-live-table textarea')) return false;
		const image = [...(event.clipboardData?.files ?? [])].find((file) => file.type.startsWith('image/'));
		if (image) return this.pasteImage(event, image);

		const text = clipboardText(event);
		if (!text) return false;
		event.preventDefault();
		const selection = this.view.state.selection.main;
		const insert = prepareClipboardText(
			text,
			selection.from > 0 ? this.view.state.sliceDoc(selection.from - 1, selection.from) : '',
			selection.to < this.view.state.doc.length ? this.view.state.sliceDoc(selection.to, selection.to + 1) : '',
		);
		this.view.dispatch({
			changes: { from: selection.from, to: selection.to, insert },
			selection: { anchor: selection.from + insert.length },
			annotations: Transaction.userEvent.of('input.paste'),
			scrollIntoView: true,
			effects: persistentContentHighlightEffect(selection.from, selection.from + insert.length),
		});
		this.view.focus();
		return true;
	}

	update(update: ViewUpdate): void {
		if (!update.docChanged) return;
		for (const [id, range] of this.pendingRanges) {
			const mappedFrom = update.changes.mapPos(range.from, range.empty ? 1 : -1);
			this.pendingRanges.set(id, {
				from: mappedFrom,
				to: range.empty ? mappedFrom : update.changes.mapPos(range.to, 1),
				empty: range.empty,
			});
		}
	}

	destroy(): void {
		for (const reader of this.readers.values()) reader.abort();
		this.readers.clear();
		this.pendingRanges.clear();
	}

	private pasteImage(event: ClipboardEvent, image: File): boolean {
		event.preventDefault();
		if (image.size > 256 * 1024) {
			this.options.onImageTooLarge?.();
			return true;
		}
		const id = ++this.nextImagePasteId;
		const selection = this.view.state.selection.main;
		this.pendingRanges.set(id, { from: selection.from, to: selection.to, empty: selection.empty });
		const reader = new FileReader();
		this.readers.set(id, reader);
		reader.addEventListener('load', () => this.finishImagePaste(id, image, String(reader.result)));
		reader.addEventListener('error', () => {
			this.releaseImagePaste(id);
			this.options.onImageReadError?.();
		});
		reader.addEventListener('abort', () => this.releaseImagePaste(id));
		reader.readAsDataURL(image);
		return true;
	}

	private finishImagePaste(id: number, image: File, dataUrl: string): void {
		const range = this.pendingRanges.get(id);
		this.releaseImagePaste(id);
		if (!range || !this.view.dom.isConnected) return;
		const markdown = `![${markdownImageAlt(image.name)}](${dataUrl})`;
		this.view.dispatch({
			changes: { from: range.from, to: range.to, insert: markdown },
			selection: { anchor: range.from + markdown.length },
			annotations: Transaction.userEvent.of('input.paste'),
			scrollIntoView: true,
			effects: persistentContentHighlightEffect(range.from, range.from + markdown.length),
		});
		this.view.focus();
	}

	private releaseImagePaste(id: number): void {
		this.pendingRanges.delete(id);
		this.readers.delete(id);
	}
}

export function markdownClipboardExtensions(options: MarkdownClipboardOptions): Extension[] {
	let controller: MarkdownClipboardController | undefined;
	return [
		ViewPlugin.define((view) => {
			controller = new MarkdownClipboardController(view, options);
			return {
				update(update) {
					controller?.update(update);
				},
				destroy() {
					controller?.destroy();
					controller = undefined;
				},
			};
		}),
		EditorView.domEventHandlers({ paste: (event) => controller?.paste(event) ?? false }),
		EditorView.clipboardInputFilter.of(normalizeClipboardText),
	];
}
