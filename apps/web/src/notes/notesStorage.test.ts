/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.unstubAllGlobals();
});

it('keeps note caches and the outbox usable when storage is denied', async () => {
	vi.stubGlobal('localStorage', {
		get length() {
			throw new DOMException('Access denied', 'SecurityError');
		},
		getItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		removeItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		key: () => null,
	});
	const { noteOutbox, parseStoredNoteOutbox, persistNoteOutbox } = await import('./outbox');
	const { cachedNotes, invalidateNoteCaches } = await import('./cache');

	expect(parseStoredNoteOutbox('{"broken":true}')).toEqual([]);
	expect(
		parseStoredNoteOutbox(
			JSON.stringify([
				{
					id: '2db41b4b-17d3-4aba-ae70-b34ef69ae306',
					changes: { content: 'draft', pinned: 'invalid' },
					updatedAt: '2026-08-20T00:00:00.000Z',
					attempts: -1,
					nextAttemptAt: null,
				},
			]),
		),
	).toMatchObject([{ id: '2db41b4b-17d3-4aba-ae70-b34ef69ae306', changes: { content: 'draft' }, attempts: 0 }]);
	expect(() => persistNoteOutbox(true)).not.toThrow();
	expect(() => invalidateNoteCaches()).not.toThrow();
	expect(cachedNotes()).toBeNull();
	noteOutbox.clear();
});
