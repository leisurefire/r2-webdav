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

function normalizeConvertedMarkdown(value: string): string {
	return normalizeClipboardText(value)
		.replace(/[\t ]+\n/g, '\n')
		.replace(/\n{2,}[\t ]+/g, '\n\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function escapeMarkdownText(value: string): string {
	return value.replace(/\s+/g, ' ').replace(/([\\`*_[\]~])/g, '\\$1');
}

function wrapInlineMarkdown(value: string, marker: string): string {
	const leading = /^\s*/.exec(value)?.[0] ?? '';
	const trailing = /\s*$/.exec(value)?.[0] ?? '';
	const body = value.slice(leading.length, value.length - trailing.length);
	return body ? `${leading}${marker}${body}${marker}${trailing}` : value;
}

function markdownCodeSpan(value: string): string {
	const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
	const marker = '`'.repeat(longest + 1);
	const padding = /^\s|\s$/.test(value) ? ' ' : '';
	return `${marker}${padding}${value}${padding}${marker}`;
}

function safeClipboardUrl(value: string): string {
	const url = value.trim();
	if (!url || /[\u0000-\u001f\u007f]/.test(url)) return '';
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLocaleLowerCase();
	if (scheme && !['http', 'https', 'mailto', 'tel'].includes(scheme)) return '';
	return url;
}

function markdownDestination(value: string): string {
	const escaped = value.replaceAll('<', '%3C').replaceAll('>', '%3E');
	return /[\s()]/.test(escaped) ? `<${escaped}>` : escaped;
}

/** Convert common rich clipboard HTML to portable Markdown without mounting or executing it. */
export function htmlClipboardMarkdown(html: string): string {
	if (html.length > MAX_CLIPBOARD_HTML_CHARACTERS || !clipboardHtmlDepthWithinLimit(html)) return '';
	const template = document.createElement('template');
	template.innerHTML = html;
	let visitedNodes = 0;
	let failed = false;
	const visit = () => {
		visitedNodes += 1;
		if (visitedNodes > MAX_CLIPBOARD_HTML_NODES) failed = true;
		return !failed;
	};
	const renderChildren = (node: Node, inPre = false): string => {
		let result = '';
		for (const child of node.childNodes) {
			result += render(child, inPre);
			if (result.length > MAX_CLIPBOARD_TEXT_CHARACTERS) {
				failed = true;
				return '';
			}
		}
		return result;
	};
	const renderList = (list: HTMLElement, depth: number): string => {
		const ordered = list.tagName === 'OL';
		let ordinal = Number.parseInt(list.getAttribute('start') ?? '1', 10);
		if (!Number.isSafeInteger(ordinal)) ordinal = 1;
		const indent = '  '.repeat(depth);
		const rows: string[] = [];
		for (const child of list.children) {
			if (child.tagName !== 'LI') continue;
			if (!visit()) return '';
			let body = '';
			const nested: HTMLElement[] = [];
			for (const itemChild of child.childNodes) {
				if (itemChild instanceof HTMLElement && (itemChild.tagName === 'UL' || itemChild.tagName === 'OL'))
					nested.push(itemChild);
				else body += render(itemChild);
			}
			body = normalizeConvertedMarkdown(body);
			const marker = ordered ? `${ordinal++}.` : '-';
			const continuation = `\n${indent}  `;
			rows.push(`${indent}${marker} ${body.replaceAll('\n', continuation)}`.trimEnd());
			for (const nestedList of nested) rows.push(renderList(nestedList, depth + 1).trimEnd());
		}
		return `${rows.join('\n')}\n\n`;
	};
	const renderTable = (table: HTMLElement): string => {
		const rows = [...table.querySelectorAll('tr')].map((row) =>
			[...row.querySelectorAll(':scope > th, :scope > td')].map((cell) =>
				normalizeConvertedMarkdown(renderChildren(cell)).replaceAll('|', '\\|').replaceAll('\n', '<br>'),
			),
		);
		const columns = Math.max(0, ...rows.map((row) => row.length));
		if (!columns) return '';
		for (const row of rows) while (row.length < columns) row.push('');
		const header = rows.shift() ?? Array.from({ length: columns }, () => '');
		const line = (row: string[]) => `| ${row.join(' | ')} |`;
		return `${line(header)}\n${line(Array.from({ length: columns }, () => '---'))}${rows.length ? `\n${rows.map(line).join('\n')}` : ''}\n\n`;
	};
	function render(node: Node, inPre = false): string {
		if (!visit()) return '';
		if (node.nodeType === Node.TEXT_NODE)
			return inPre ? (node.textContent ?? '') : escapeMarkdownText(node.textContent ?? '');
		if (!(node instanceof HTMLElement) || HTML_IGNORED_ELEMENTS.has(node.tagName)) return '';
		const tag = node.tagName;
		if (tag === 'BR') return '  \n';
		if (tag === 'HR') return '\n---\n\n';
		if (tag === 'UL' || tag === 'OL') return renderList(node, 0);
		if (tag === 'TABLE') return renderTable(node);
		if (tag === 'PRE') {
			let value = normalizeClipboardText(node.textContent ?? '').replace(/^\n|\n$/g, '');
			const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
			const fence = '`'.repeat(Math.max(3, longest + 1));
			const code = node.querySelector(':scope > code');
			const language = /(?:^|\s)language-([\w+-]+)/.exec(code?.className ?? '')?.[1] ?? '';
			return `\n${fence}${language}\n${value}\n${fence}\n\n`;
		}
		if (tag === 'CODE') return markdownCodeSpan(node.textContent ?? '');
		if (tag === 'A') {
			const body = renderChildren(node).trim() || node.getAttribute('href')?.trim() || '';
			const url = safeClipboardUrl(node.getAttribute('href') ?? '');
			return url ? `[${body}](${markdownDestination(url)})` : body;
		}
		if (tag === 'IMG') {
			const alt = escapeMarkdownText(node.getAttribute('alt')?.trim() || 'Image');
			const url = safeClipboardUrl(node.getAttribute('src') ?? '');
			// Keep remote images as links: rendering pasted trackers automatically would cross a privacy boundary.
			return url ? `[${alt}](${markdownDestination(url)})` : alt;
		}
		if (tag === 'INPUT' && node.getAttribute('type')?.toLocaleLowerCase() === 'checkbox')
			return `${(node as HTMLInputElement).checked ? '[x]' : '[ ]'} `;
		const children = renderChildren(node, inPre);
		if (tag === 'STRONG' || tag === 'B') return wrapInlineMarkdown(children, '**');
		if (tag === 'EM' || tag === 'I') return wrapInlineMarkdown(children, '*');
		if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') return wrapInlineMarkdown(children, '~~');
		if (tag === 'MARK') return wrapInlineMarkdown(children, '==');
		if (/^H[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${children.trim()}\n\n`;
		if (tag === 'BLOCKQUOTE') {
			const body = normalizeConvertedMarkdown(children);
			return body
				? `${body
						.split('\n')
						.map((line) => `> ${line}`)
						.join('\n')}\n\n`
				: '';
		}
		if (HTML_LINE_BREAK_ELEMENTS.has(tag)) return `${children.trim()}\n\n`;
		return children;
	}
	try {
		const markdown = normalizeConvertedMarkdown(renderChildren(template.content));
		return failed || markdown.length > MAX_CLIPBOARD_TEXT_CHARACTERS ? '' : markdown;
	} catch {
		return '';
	}
}

export function markdownImageAlt(name: string): string {
	const normalized = (name || 'image')
		.replace(/[\r\n]+/g, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.trim()
		.slice(0, 255);
	return (normalized || 'image').replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]');
}

function clipboardText(event: ClipboardEvent, plainText = false): string {
	const data = event.clipboardData;
	if (!data) return '';
	if (plainText) return prepareClipboardText(data.getData('text/plain'));
	const markdown = data.getData('text/markdown') || data.getData('text/x-markdown');
	if (markdown) return prepareClipboardText(markdown);
	const html = data.getData('text/html');
	if (html) {
		const converted = htmlClipboardMarkdown(html);
		if (converted) return prepareClipboardText(converted);
	}
	return readClipboardText((type) => data.getData(type));
}

class MarkdownClipboardController {
	private nextImagePasteId = 0;
	private readonly pendingRanges = new Map<number, PendingImageRange>();
	private readonly readers = new Map<number, FileReader>();
	private pasteAsPlainText = false;

	constructor(
		private readonly view: EditorView,
		private readonly options: MarkdownClipboardOptions,
	) {}

	keydown(event: KeyboardEvent): boolean {
		if (event.key.toLocaleLowerCase() === 'v' && event.shiftKey && (event.ctrlKey || event.metaKey) && !event.altKey) {
			this.pasteAsPlainText = true;
			window.setTimeout(() => (this.pasteAsPlainText = false), 0);
		}
		return false;
	}

	paste(event: ClipboardEvent): boolean {
		if ((event.target as HTMLElement | null)?.closest('.cm-live-table textarea')) return false;
		const image = [...(event.clipboardData?.files ?? [])].find((file) => file.type.startsWith('image/'));
		if (image) return this.pasteImage(event, image);

		const text = clipboardText(event, this.pasteAsPlainText);
		this.pasteAsPlainText = false;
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
		EditorView.domEventHandlers({
			keydown: (event) => controller?.keydown(event) ?? false,
			paste: (event) => controller?.paste(event) ?? false,
		}),
		EditorView.clipboardInputFilter.of(normalizeClipboardText),
	];
}
