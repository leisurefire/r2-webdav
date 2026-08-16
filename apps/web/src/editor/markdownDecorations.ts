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

export function collectInlineFormatBlocks(
	state: EditorState,
	structuralBlocks: StructuralBlock[],
): InlineFormatBlock[] {
	const candidates: InlineFormatBlock[] = [];
	const structuralIndex = createRangeIndex(structuralBlocks);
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
	for (const line of state.doc.toString().split('\n')) {
		for (const range of collectInlineExcludedRanges(line))
			add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind });
		for (const range of collectObsidianInlineRanges(line))
			add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind });
		for (const range of collectWikiLinkRanges(line))
			add({ from: lineOffset + range.from, to: lineOffset + range.to, kind: range.kind, name: range.kind });
		lineOffset += line.length + 1;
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

function containingRange(ranges: Array<{ from: number; to: number }>, from: number, to: number) {
	return ranges
		.filter((range) => range.from <= from && range.to >= to)
		.sort((left, right) => left.to - left.from - (right.to - right.from))[0];
}

type DocumentDecorationAnalysis = {
	tree: ReturnType<typeof syntaxTree>;
	text: string;
	blocks: StructuralBlock[];
	blockIndex: RangeIndex;
	inlineBlocks: InlineFormatBlock[];
	inlineIndex: RangeIndex;
	listItems: Array<{ from: number; to: number }>;
	headings: Array<{ from: number; to: number }>;
	resolvedLinks: Map<string, ResolvedLink>;
	selectionActivations: RangeSet<SelectionActivation>;
};

const documentAnalysisCache = new WeakMap<object, DocumentDecorationAnalysis>();
const decorationActivationKeys = new WeakMap<object, string>();

class SelectionActivation extends RangeValue {
	constructor(
		readonly key: string,
		readonly strict: boolean,
	) {
		super();
	}
}

function analyzeDocument(state: EditorState): DocumentDecorationAnalysis {
	const tree = syntaxTree(state);
	const cached = documentAnalysisCache.get(state.doc);
	if (cached?.tree === tree) return cached;
	const text = state.doc.toString();
	const structuralBlocks = collectStructuralBlocks(text);
	const quoteBlocks: StructuralBlock[] = [];
	tree.iterate({
		enter(node) {
			if (node.name !== 'Blockquote') return;
			if (!structuralBlocks.some((block) => node.from < block.to && node.to > block.from))
				quoteBlocks.push({ from: node.from, to: node.to, kind: 'quote' });
			return false;
		},
	});
	const blocks = [...structuralBlocks, ...quoteBlocks].sort((left, right) => left.from - right.from);
	const blockIndex = createRangeIndex(blocks);
	const inlineBlocks = collectInlineFormatBlocks(state, blocks);
	const inlineIndex = createRangeIndex(inlineBlocks);
	const listItems: Array<{ from: number; to: number }> = [];
	const headings: Array<{ from: number; to: number }> = [];
	const activationRanges: Array<ReturnType<SelectionActivation['range']>> = [];
	const addActivation = (kind: string, from: number, to: number, strict = false) => {
		if (to > from) activationRanges.push(new SelectionActivation(`${kind}:${from}:${to}`, strict).range(from, to));
	};
	for (const block of blocks) addActivation('block', block.from, block.to);
	for (const inline of inlineBlocks) addActivation('inline', inline.from, inline.to, true);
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
		},
	});
	const references = new Map<string, LinkDefinition>();
	tree.iterate({
		enter(node) {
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
	const resolvedLinks = new Map<string, ResolvedLink>();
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
		listItems,
		headings,
		resolvedLinks,
		selectionActivations: RangeSet.of(activationRanges, true),
	};
	documentAnalysisCache.set(state.doc, analysis);
	return analysis;
}

function selectionActivationKey(state: EditorState, analysis: DocumentDecorationAnalysis): string {
	const active = new Set<string>();
	for (const selection of state.selection.ranges) {
		const queryFrom = selection.empty ? Math.max(0, selection.from - 1) : selection.from;
		const queryTo = selection.empty ? Math.min(state.doc.length, selection.to + 1) : selection.to;
		analysis.selectionActivations.between(queryFrom, queryTo, (from, to, value) => {
			const touches = selection.empty
				? value.strict
					? selection.from > from && selection.from < to
					: selection.from >= from && selection.from <= to
				: selection.from < to && selection.to > from;
			if (touches) active.add(value.key);
		});
	}
	return [...active].sort().join('|');
}

export function buildLivePreviewDecorations(state: EditorState): DecorationSet {
	try {
		const { tree, text, blocks, blockIndex, inlineBlocks, inlineIndex, listItems, headings, resolvedLinks } =
			analyzeDocument(state);
		const decorations: { from: number; to: number; value: Decoration }[] = [];
		const add = (from: number, to: number, value: Decoration) => decorations.push({ from, to, value });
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
			const source = text.slice(inline.from, inline.to);
			if (inline.kind === 'comment') add(inline.from, inline.to, Decoration.replace({}));
			else if (inline.kind === 'math')
				add(
					inline.from,
					inline.to,
					Decoration.replace({ widget: new InlineMathWidget(source.slice(1, -1), inline.from, inline.to) }),
				);
			else if (inline.kind === 'link')
				add(
					inline.from,
					inline.to,
					Decoration.replace({
						widget: new LinkWidget(source, inline.from, inline.to, resolvedLinks.get(`${inline.from}:${inline.to}`)),
					}),
				);
			else if (inline.kind === 'image')
				add(inline.from, inline.to, Decoration.replace({ widget: new ImageWidget(source, inline.from, inline.to) }));
			else if (inline.kind === 'wikilink' || inline.kind === 'embed') {
				const wiki = collectWikiLinkRanges(source)[0];
				if (wiki)
					add(
						inline.from,
						inline.to,
						Decoration.replace({
							widget: new WikiLinkWidget(source, inline.from, inline.to, { ...wiki, from: 0, to: source.length }),
						}),
					);
			} else
				add(
					inline.from,
					inline.to,
					Decoration.replace({ widget: new InlineMarkdownWidget(source, inline.from, inline.to, inline.kind) }),
				);
		}
		for (let lineNo = 1; lineNo <= state.doc.lines; lineNo += 1) {
			const line = state.doc.line(lineNo);
			if (rangeIndexContainsPoint(blockIndex, line.from)) continue;
			const listLine = /^(\s*)(?:[-+*]|\d+[.)])\s+/.exec(line.text);
			if (listLine) {
				const indent = listLine[1]!.replace(/\t/g, '  ').length;
				const depth = Math.min(8, Math.max(1, Math.floor(indent / 2) + 1));
				add(line.from, line.from, Decoration.line({ class: `cm-live-list-line cm-live-list-depth-${depth}` }));
			}
			const task = /^(\s*(?:[-+*]|\d+[.)])\s+)\[([ xX])\]\s+/.exec(line.text);
			if (task) {
				const markerFrom = line.from + task[1].length;
				const markerTo = markerFrom + 3;
				const itemRange = containingRange(listItems, markerFrom, Math.min(line.to, markerTo + 1)) ?? {
					from: line.from,
					to: line.to,
				};
				if (!selectionTouchesRange(state, itemRange.from, itemRange.to))
					add(
						markerFrom,
						markerTo,
						Decoration.replace({ widget: new CheckboxWidget(task[2].toLowerCase() === 'x', markerFrom, markerTo) }),
					);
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
		const result = Decoration.set(
			decorations.map((item) => item.value.range(item.from, item.to)),
			true,
		);
		decorationActivationKeys.set(result, selectionActivationKey(state, analyzeDocument(state)));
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
		if (!transaction.selection) return decorations;
		const nextKey = selectionActivationKey(transaction.state, analyzeDocument(transaction.state));
		return decorationActivationKeys.get(decorations) === nextKey
			? decorations
			: buildLivePreviewDecorations(transaction.state);
	},
	provide: (field) => EditorView.decorations.from(field),
});
