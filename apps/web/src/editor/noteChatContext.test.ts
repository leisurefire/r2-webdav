import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
	buildNumberedNoteContext,
	citationExcerptFromContext,
	MAX_NOTE_CHAT_CONTEXT_CHARACTERS,
	updateLatestChangeWithRetry,
} from './noteChat';

describe('bounded note chat context', () => {
	it('preserves source line numbers without split/map intermediates', () => {
		const context = buildNumberedNoteContext('alpha\nbeta\n', 42);
		expect(context.editableContext).toBe('alpha\nbeta\n');
		expect(context.numberedContext).toBe('42: alpha\n43: beta\n44: ');
		expect(context.truncated).toBe(false);
	});

	it('bounds both numbered and editable forms for a multi-megabyte note', () => {
		const context = buildNumberedNoteContext(`first\n${'x'.repeat(2 * 1024 * 1024)}`, 7, true);
		expect(context.editableContext.length).toBeLessThanOrEqual(MAX_NOTE_CHAT_CONTEXT_CHARACTERS);
		expect(context.numberedContext.length).toBeLessThanOrEqual(MAX_NOTE_CHAT_CONTEXT_CHARACTERS);
		expect(context.numberedContext.startsWith('7: first\n8: ')).toBe(true);
		expect(context.numberedContext).toContain('[Context truncated;');
		expect(context.truncated).toBe(true);
	});
});

it('derives citations from the bounded request snapshot rather than the live editor', () => {
	const snapshot = 'old line one\nold line two\nold line three';
	expect(citationExcerptFromContext(snapshot, 10, { startLine: 11, endLine: 12 })).toBe('old line two\nold line three');
	expect(citationExcerptFromContext(snapshot, 10, { startLine: 9, endLine: 10 })).toBe('');
});

it('patches only review state and retries while the streamed chat archive is being created', async () => {
	const saved = {
		id: 'chat',
		title: 'Chat',
		createdAt: '2026-08-29T00:00:00.000Z',
		updatedAt: '2026-08-29T00:00:00.000Z',
		contextKey: 'context',
		contextLabel: 'Note',
		messages: [],
	};
	const update = vi.fn().mockRejectedValueOnce(new ApiError('not archived yet', 404)).mockResolvedValue(saved);
	const delay = vi.fn().mockResolvedValue(undefined);
	await expect(updateLatestChangeWithRetry('note', 'chat', null, update, delay)).resolves.toEqual(saved);
	expect(update).toHaveBeenCalledTimes(2);
	expect(update).toHaveBeenLastCalledWith('note', 'chat', { latestChange: null });
	expect(delay).toHaveBeenCalledWith(100);
});
