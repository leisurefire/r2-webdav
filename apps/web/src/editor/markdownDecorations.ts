import { EditorState, RangeSet, RangeValue, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { isMarkdownHeadingNode } from './markdownLiveHeadings';
import {
	collectInlineExcludedRanges,
	collectObsidianInlineRanges,
	collectStructuralBlocks,
	collectWikiLinkRanges,
	type StructuralBlock,
} from './markdownStructure';
import {
	BlockWidget,
	CheckboxWidget,
	HorizontalRuleWidget,
	ImageWidget,
	InlineMarkdownWidget,
	InlineMathWidget,
	LinkWidget,
	ListMarkerWidget,
	WikiLinkWidget,
} from './markdownWidgets';

type LinkDefinition = { href: string; title?: string };
type ResolvedLink = LinkDefinition & { label: string };
type InlineFormatKind = 'format' | 'code' | 'math' | 'highlight' | 'link' | 'image' | 'comment' | 'wikilink' | 'embed';

export type InlineFormatBlock = {
	from: number;
	to: number;
	kind: InlineFormatKind;
	name?: string;
};

const inlineFormatNodeNames = new Set([
	'StrongEmphasis',
	'Emphasis',
	'Strikethrough',
	'InlineCode',
	'Link',
	'Image',
	'Autolink',
	'URL',
]);

function normalizeReferenceLabel(value: string): string {
	return value
		.replace(/\\([\\[\]])/g, '$1')
		.trim()
		.replace(/\s+/g, ' ')
		.toLocaleLowerCase();
}

function markdownDestination(value: string): string {
	const trimmed = value.trim();
	const destination = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
	return destination.replace(/\\([\\()<>{}\[\]])/g, '$1');
}

function markdownLinkTitle(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'")) ||
		(trimmed.startsWith('(') && trimmed.endsWith(')'))
	)
		return trimmed.slice(1, -1);
	return trimmed;
}

function inlineFormatKind(nodeName: string): InlineFormatKind {
	if (nodeName === 'InlineCode') return 'code';
	if (nodeName === 'Link' || nodeName === 'Autolink' || nodeName === 'URL') return 'link';
	if (nodeName === 'Image') return 'image';
	return 'format';
}

type SourceRange = { from: number; to: number };

type RangeIndex = {
	starts: number[];
	maxEnds: number[];
};

function upperBound(values: readonly number[], target: number): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (values[middle] <= target) low = middle + 1;
		else high = middle;
	}
	return low;
}

function lowerBound(values: readonly number[], target: number): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (values[middle] < target) low = middle + 1;
		else high = middle;
	}
	return low;
}

function createRangeIndex(ranges: readonly SourceRange[]): RangeIndex {
	const sorted = [...ranges].sort((left, right) => left.from - right.from || right.to - left.to);
	const starts: number[] = [];
	const maxEnds: number[] = [];
	let maxEnd = -1;
	for (const range of sorted) {
		starts.push(range.from);
		maxEnd = Math.max(maxEnd, range.to);
		maxEnds.push(maxEnd);
	}
	return { starts, maxEnds };
}

function rangeIndexContains(index: RangeIndex, from: number, to: number): boolean {
	const candidate = upperBound(index.starts, from) - 1;
	return candidate >= 0 && index.maxEnds[candidate] >= to;
}

function rangeIndexContainsPoint(index: RangeIndex, position: number): boolean {
	const candidate = upperBound(index.starts, position) - 1;
	return candidate >= 0 && index.maxEnds[candidate] > position;
}

function rangeIndexOverlaps(index: RangeIndex, from: number, to: number): boolean {
	const candidate = lowerBound(index.starts, to) - 1;
	return candidate >= 0 && index.maxEnds[candidate] > from;
}

type ListLine = SourceRange & { depth: number; task?: { from: number; checked: boolean } };

export function collectInlineFormatBlocks(
	state: EditorState,
	structuralBlocks: StructuralBlock[],
	documentText = state.doc.toString(),
): InlineFormatBlock[] {
	return scanInlineBlocks(state, documentText, createRangeIndex(structuralBlocks));
}

function scanInlineBlocks(
	state: EditorState,
	documentText: string,
	structuralIndex: RangeIndex,
	listLines?: ListLine[],
): InlineFormatBlock[] {
	const candidates: InlineFormatBlock[] = [];
	const add = (candidate: InlineFormatBlock) => {
		if (candidate.to <= candidate.from || rangeIndexContains(structuralIndex, candidate.from, candidate.to)) return;
		candidates.push(candidate);
	};
	syntaxTree(state).iterate({
		enter(node) {
			if (node.name === 'LinkReference') return false;
			if (inlineFormatNodeNames.has(node.name))
				add({ from: node.from, to: node.to, kind: inlineFormatKind(node.name), name: node.name });
		},
	});

	let lineOffset = 0;
	while (lineOffset <= documentText.length) {
		const newline = documentText.indexOf('\n', lineOffset);
		const lineEnd = newline < 0 ? documentText.length : newline;
		const line = documentText.slice(lineOffset, lineEnd);
		// A structural widget owns all of its source, including list-like and math-like text.
		if (line.length === 0 || rangeIndexContains(structuralIndex, lineOffset, lineEnd)) {
			lineOffset = lineEnd + 1;
			continue;
		}
		if (listLines) {
			const prefix = /^(\s*)(?:[-+*]|\d+[.)])\s+/.exec(line);
			if (prefix) {
				const indent = prefix[1].replace(/\t/g, '  ').length;
				const task = /^\[([ xX])\]\s+/.exec(line.slice(prefix[0].length));
				listLines.push({
					from: lineOffset,
					to: lineEnd,
					depth: Math.min(8, Math.floor(indent / 2) + 1),
					task: task ? { from: lineOffset + prefix[0].length, checked: task[1].toLowerCase() === 'x' } : undefined,
				});
			}
		}
		const excluded = collectInlineExcludedRanges(line);
		for (const range of excluded) add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind });
		for (const range of collectObsidianInlineRanges(line, excluded))
			add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind });
		for (const range of collectWikiLinkRanges(line, excluded))
			add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind, name: range.kind });
		if (newline < 0) break;
		lineOffset = newline + 1;
	}

	const priority: Record<InlineFormatKind, number> = {
		link: 7,
		image: 6,
		wikilink: 5,
		embed: 5,
		math: 4,
		code: 3,
		highlight: 2,
		format: 1,
		comment: 0,
	};
	const byRange = new Map<string, InlineFormatBlock>();
	for (const candidate of candidates) {
		const key = `${candidate.from}:${candidate.to}`;
		const previous = byRange.get(key);
		if (!previous || priority[candidate.kind] > priority[previous.kind]) byRange.set(key, candidate);
	}
	const sorted = [...byRange.values()].sort((left, right) => left.from - right.from || right.to - left.to);
	const outermost: InlineFormatBlock[] = [];
	let coveringEnd = -1;
	for (const candidate of sorted) {
		if (candidate.to <= coveringEnd) continue;
		outermost.push(candidate);
		coveringEnd = candidate.to;
	}
	return outermost;
}

export function selectionTouchesRange(state: EditorState, from: number, to: number): boolean {
	return state.selection.ranges.some((selection) =>
		selection.empty ? selection.from >= from && selection.from <= to : selection.from < to && selection.to > from,
	);
}

function selectionTouchesInlineRange(state: EditorState, from: number, to: number): boolean {
	return state.selection.ranges.some((selection) =>
		selection.empty ? selection.from > from && selection.from < to : selection.from < to && selection.to > from,
	);
}

type ContainingRangeIndex = {
	ranges: Array<{ from: number; to: number }>;
	starts: number[];
	parents: number[];
};

function createContainingRangeIndex(ranges: Array<{ from: number; to: number }>): ContainingRangeIndex {
	const sorted = [...ranges].sort((left, right) => left.from - right.from || right.to - left.to);
	const parents = new Array<number>(sorted.length).fill(-1);
	const stack: number[] = [];
	for (let index = 0; index < sorted.length; index += 1) {
		const range = sorted[index];
		while (stack.length && sorted[stack.at(-1)!].to <= range.from) stack.pop();
		while (stack.length && sorted[stack.at(-1)!].to < range.to) stack.pop();
		parents[index] = stack.at(-1) ?? -1;
		stack.push(index);
	}
	return { ranges: sorted, starts: sorted.map((range) => range.from), parents };
}

function containingRange(index: ContainingRangeIndex, from: number, to: number) {
	let candidate = upperBound(index.starts, from) - 1;
	while (candidate >= 0) {
		const range = index.ranges[candidate];
		if (range.from <= from && range.to >= to) return range;
		candidate = index.parents[candidate];
	}
	return undefined;
}

type DocumentDecorationAnalysis = {
	tree: ReturnType<typeof syntaxTree>;
	text: string;
	blocks: StructuralBlock[];
	blockIndex: RangeIndex;
	inlineBlocks: InlineFormatBlock[];
	inlineIndex: RangeIndex;
	listItems: ContainingRangeIndex;
	listLines: ListLine[];
	headings: ContainingRangeIndex;
	resolvedLinks: Map<string, ResolvedLink>;
	selectionActivations: RangeSet<SelectionActivation>;
};

const documentAnalysisCache = new WeakMap<object, DocumentDecorationAnalysis>();
type Activation = { key: string; inline?: InlineFormatBlock };
const decorationActivations = new WeakMap<EditorState, Activation>();

class SelectionActivation extends RangeValue {
	constructor(
		readonly key: string,
		readonly inline?: InlineFormatBlock,
	) {
		super();
	}
}

export function collectUncoveredQuoteBlocks(
	state: EditorState,
	structuralBlocks: readonly StructuralBlock[],
): StructuralBlock[] {
	const structuralIndex = createRangeIndex(structuralBlocks);
	const quoteBlocks: StructuralBlock[] = [];
	syntaxTree(state).iterate({
		enter(node) {
			if (node.name !== 'Blockquote') return;
			if (!rangeIndexOverlaps(structuralIndex, node.from, node.to))
				quoteBlocks.push({ from: node.from, to: node.to, kind: 'quote' });
			return false;
		},
	});
	return quoteBlocks;
}

function analyzeDocument(state: EditorState): DocumentDecorationAnalysis {
	const tree = syntaxTree(state);
	const cached = documentAnalysisCache.get(state.doc);
	if (cached?.tree === tree) return cached;
	const text = state.doc.toString();
	const structuralBlocks = collectStructuralBlocks(text);
	const quoteBlocks = collectUncoveredQuoteBlocks(state, structuralBlocks);
	const blocks = [...structuralBlocks, ...quoteBlocks].sort((left, right) => left.from - right.from);
	const blockIndex = createRangeIndex(blocks);
	const listLines: ListLine[] = [];
	const inlineBlocks = scanInlineBlocks(state, text, blockIndex, listLines);
	const inlineIndex = createRangeIndex(inlineBlocks);
	const listItems: Array<{ from: number; to: number }> = [];
	const headings: Array<{ from: number; to: number }> = [];
	const references = new Map<string, LinkDefinition>();
	const activationRanges: Array<ReturnType<SelectionActivation['range']>> = [];
	const addActivation = (kind: string, from: number, to: number, inline?: InlineFormatBlock) => {
		if (to > from) activationRanges.push(new SelectionActivation(`${kind}:${from}:${to}`, inline).range(from, to));
	};
	for (const block of blocks) addActivation('block', block.from, block.to);
	for (const inline of inlineBlocks) addActivation('inline', inline.from, inline.to, inline);
	tree.iterate({
		enter(node) {
			if (node.name === 'ListItem') {
				listItems.push({ from: node.from, to: node.to });
				addActivation('list', node.from, node.to);
			}
			if (isMarkdownHeadingNode(node.name)) {
				headings.push({ from: node.from, to: node.to });
				addActivation('heading', node.from, node.to);
			}
			if (node.name === 'HorizontalRule' || node.name === 'LinkReference') addActivation(node.name, node.from, node.to);
			if (node.name !== 'LinkReference') return;
			const label = node.node.getChild('LinkLabel');
			const destination = node.node.getChild('URL');
			if (label && destination) {
				const title = node.node.getChild('LinkTitle');
				references.set(normalizeReferenceLabel(state.sliceDoc(label.from + 1, label.to - 1)), {
					href: markdownDestination(state.sliceDoc(destination.from, destination.to)),
					...(title ? { title: markdownLinkTitle(state.sliceDoc(title.from, title.to)) } : {}),
				});
			}
			return false;
		},
	});
	const itemIndex = createContainingRangeIndex(listItems);
	for (const line of listLines) {
		if (line.task && !containingRange(itemIndex, line.task.from, Math.min(line.to, line.task.from + 4)))
			addActivation('task', line.from, line.to);
	}
	const resolvedLinks = new Map<string, ResolvedLink>();
	if (references.size)
		tree.iterate({
			enter(node) {
				if (node.name !== 'Link' || node.node.getChild('URL')) return;
				const marks = node.node.getChildren('LinkMark');
				const labelStart = marks[0]?.to ?? node.from + 1;
				const labelEnd = marks[1]?.from ?? labelStart;
				const label = state.sliceDoc(labelStart, labelEnd);
				const referenceLabel = node.node.getChild('LinkLabel');
				const key = normalizeReferenceLabel(
					referenceLabel ? state.sliceDoc(referenceLabel.from + 1, referenceLabel.to - 1) || label : label,
				);
				const definition = references.get(key);
				if (definition) resolvedLinks.set(`${node.from}:${node.to}`, { ...definition, label });
			},
		});
	const analysis = {
		tree,
		text,
		blocks,
		blockIndex,
		inlineBlocks,
		inlineIndex,
		listItems: itemIndex,
		listLines,
		headings: createContainingRangeIndex(headings),
		resolvedLinks,
		selectionActivations: RangeSet.of(activationRanges, true),
	};
	documentAnalysisCache.set(state.doc, analysis);
	return analysis;
}

function selectionActivation(state: EditorState, analysis: DocumentDecorationAnalysis): Activation {
	let inline: InlineFormatBlock | undefined;
	const active = new Set<string>();
	for (const selection of state.selection.ranges) {
		const queryFrom = selection.empty ? Math.max(0, selection.from - 1) : selection.from;
		const queryTo = selection.empty ? Math.min(state.doc.length, selection.to + 1) : selection.to;
		analysis.selectionActivations.between(queryFrom, queryTo, (from, to, value) => {
			const touches = selection.empty
				? value.inline
					? selection.from > from && selection.from < to
					: selection.from >= from && selection.from <= to
				: selection.from < to && selection.to > from;
			if (touches) {
				active.add(value.key);
				inline = value.inline;
			}
		});
	}
	return { key: [...active].sort().join('|'), inline: active.size === 1 ? inline : undefined };
}

function inlineDecoration(
	inline: InlineFormatBlock,
	text: string,
	links: Map<string, ResolvedLink>,
): Decoration | null {
	const { from, to, kind } = inline;
	const source = text.slice(from, to);
	switch (kind) {
		case 'comment':
			return Decoration.replace({});
		case 'math':
			return Decoration.replace({ widget: new InlineMathWidget(source.slice(1, -1), from, to) });
		case 'link':
			return Decoration.replace({ widget: new LinkWidget(source, from, to, links.get(`${from}:${to}`)) });
		case 'image':
			return Decoration.replace({ widget: new ImageWidget(source, from, to) });
		case 'wikilink':
		case 'embed': {
			const wiki = collectWikiLinkRanges(source)[0];
			return wiki
				? Decoration.replace({ widget: new WikiLinkWidget(source, from, to, { ...wiki, from: 0, to: source.length }) })
				: null;
		}
		default:
			return Decoration.replace({ widget: new InlineMarkdownWidget(source, from, to, kind) });
	}
}

// Only isolated inline spans are independent. Headings, lists, blocks and multi-range
// selections can affect several decorations and use the full builder.
function moveInlinePreview(
	decorations: DecorationSet,
	previous: Activation,
	next: Activation,
	analysis: DocumentDecorationAnalysis,
): DecorationSet {
	const leaving = previous.inline;
	const entering = next.inline;
	const restored = leaving && inlineDecoration(leaving, analysis.text, analysis.resolvedLinks);
	return decorations.update({
		add: restored ? [restored.range(leaving!.from, leaving!.to)] : [],
		...(entering && {
			filterFrom: entering.from,
			filterTo: entering.to,
			filter: (from: number, to: number) => from !== entering.from || to !== entering.to,
		}),
	});
}

export function buildLivePreviewDecorations(state: EditorState): DecorationSet {
	try {
		const { tree, text, blocks, blockIndex, inlineBlocks, inlineIndex, listItems, listLines, headings, resolvedLinks } =
			analyzeDocument(state);
		const decorations: ReturnType<Decoration['range']>[] = [];
		const add = (from: number, to: number, value: Decoration) => decorations.push(value.range(from, to));
		for (const block of blocks) {
			const touched = selectionTouchesRange(state, block.from, block.to);
			if (!touched)
				add(
					block.from,
					block.to,
					Decoration.replace({ widget: new BlockWidget(block, text.slice(block.from, block.to)), block: true }),
				);
			else {
				let position = block.from;
				while (position <= block.to && position <= state.doc.length) {
					const line = state.doc.lineAt(position);
					add(line.from, line.from, Decoration.line({ class: `cm-live-raw-block cm-live-raw-${block.kind}` }));
					if (line.to >= block.to || line.to === state.doc.length) break;
					position = line.to + 1;
				}
			}
		}
		for (const inline of inlineBlocks) {
			if (selectionTouchesInlineRange(state, inline.from, inline.to)) continue;
			const decoration = inlineDecoration(inline, text, resolvedLinks);
			if (decoration) add(inline.from, inline.to, decoration);
		}
		const taskBullets = new Map<number, number>();
		for (const line of listLines) {
			if (rangeIndexContainsPoint(blockIndex, line.from)) continue;
			add(line.from, line.from, Decoration.line({ class: `cm-live-list-line cm-live-list-depth-${line.depth}` }));
			if (!line.task) continue;
			const { from, checked } = line.task;
			const to = from + 3;
			const item = containingRange(listItems, from, Math.min(line.to, to + 1)) ?? line;
			if (!selectionTouchesRange(state, item.from, item.to)) {
				// A checkbox already serves as the bullet. Retain ordered list numbers.
				if (item.from >= line.from && '-+*'.includes(text[item.from])) taskBullets.set(item.from, from);
				const label = text.slice(to, Math.min(line.to, to + 160)).trim();
				add(from, to, Decoration.replace({ widget: new CheckboxWidget(checked, from, to, label) }));
			}
		}
		tree.iterate({
			from: 0,
			to: state.doc.length,
			enter(node) {
				if (rangeIndexContains(inlineIndex, node.from, node.to)) return;
				if (rangeIndexOverlaps(blockIndex, node.from, node.to)) return;
				const isActive = selectionTouchesRange(state, node.from, node.to);
				if (node.name === 'HorizontalRule') {
					if (!isActive)
						add(node.from, node.to, Decoration.replace({ widget: new HorizontalRuleWidget(node.from, node.to) }));
					return;
				}
				if (isMarkdownHeadingNode(node.name)) {
					const level = node.name.at(-1);
					add(node.from, node.to, Decoration.mark({ class: `cm-live-heading cm-live-h${level}` }));
					if (!isActive) {
						const headerMark = node.node.getChild('HeaderMark');
						if (headerMark) {
							let contentStart = headerMark.to;
							while (contentStart < node.to && /\s/.test(state.sliceDoc(contentStart, contentStart + 1)))
								contentStart += 1;
							if (contentStart > headerMark.to) add(headerMark.to, contentStart, Decoration.replace({}));
						}
					}
					return;
				}
				if (node.name === 'LinkReference') {
					if (!isActive) add(node.from, node.to, Decoration.replace({}));
					return false;
				}
				if (
					['HeaderMark', 'EmphasisMark', 'CodeMark', 'LinkMark', 'StrikethroughMark', 'QuoteMark', 'ListMark'].includes(
						node.name,
					)
				) {
					const activationRange =
						node.name === 'HeaderMark'
							? containingRange(headings, node.from, node.to)
							: node.name === 'ListMark'
								? containingRange(listItems, node.from, node.to)
								: undefined;
					const markerActive = activationRange
						? selectionTouchesRange(state, activationRange.from, activationRange.to)
						: isActive;
					if (!markerActive && node.name === 'QuoteMark') add(node.from, node.to, Decoration.replace({}));
					else if (!markerActive && node.name === 'ListMark' && taskBullets.has(node.from))
						add(node.from, taskBullets.get(node.from)!, Decoration.replace({}));
					else if (!markerActive && node.name === 'ListMark')
						add(
							node.from,
							node.to,
							Decoration.replace({
								widget: new ListMarkerWidget(state.sliceDoc(node.from, node.to), node.from, node.to),
							}),
						);
					else if (!markerActive) add(node.from, node.to, Decoration.replace({}));
				}
			},
		});
		const result = Decoration.set(decorations, true);
		decorationActivations.set(state, selectionActivation(state, analyzeDocument(state)));
		return result;
	} catch {
		return Decoration.none;
	}
}

export const livePreviewField = StateField.define<DecorationSet>({
	create: buildLivePreviewDecorations,
	update(decorations, transaction) {
		if (transaction.docChanged || syntaxTree(transaction.startState) !== syntaxTree(transaction.state))
			return buildLivePreviewDecorations(transaction.state);
		const previous = decorationActivations.get(transaction.startState);
		if (!previous) return buildLivePreviewDecorations(transaction.state);
		if (!transaction.selection) {
			decorationActivations.set(transaction.state, previous);
			return decorations;
		}
		const analysis = analyzeDocument(transaction.state);
		const next = selectionActivation(transaction.state, analysis);
		decorationActivations.set(transaction.state, next);
		if (previous.key === next.key) return decorations;
		if ((!previous.key || previous.inline) && (!next.key || next.inline))
			return moveInlinePreview(decorations, previous, next, analysis);
		return buildLivePreviewDecorations(transaction.state);
	},
	provide: (field) => EditorView.decorations.from(field),
});
