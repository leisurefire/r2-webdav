import { MAX_AI_CONTEXT_CHARACTERS } from '../api/client';

interface SliceableDocument {
	length: number;
	sliceString: (from: number, to?: number) => string;
}

const EARLIER_OMITTED = '[Earlier document content omitted]\n';
const LATER_OMITTED = '\n[Later document content omitted]';

/** Build a bounded background window centered on the active editor position. */
export function boundedDocumentContext(document: SliceableDocument, position: number): string | undefined {
	if (document.length === 0) return undefined;
	if (document.length <= MAX_AI_CONTEXT_CHARACTERS) return document.sliceString(0, document.length);
	const contentBudget = MAX_AI_CONTEXT_CHARACTERS - EARLIER_OMITTED.length - LATER_OMITTED.length;
	const cursor = Math.max(0, Math.min(position, document.length));
	const from = Math.max(0, Math.min(cursor - Math.floor(contentBudget / 2), document.length - contentBudget));
	const to = Math.min(document.length, from + contentBudget);
	const prefix = from > 0 ? EARLIER_OMITTED : '';
	const suffix = to < document.length ? LATER_OMITTED : '';
	return `${prefix}${document.sliceString(from, to)}${suffix}`;
}
