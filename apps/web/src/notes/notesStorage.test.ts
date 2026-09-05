/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import { MAX_NOTE_MUTATION_BYTES, MAX_NOTE_PAGE_ITEMS, normalizeNotePage, noteMutationRequestFits } from './validation';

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

it('rejects malformed and oversized persistent note pages', () => {
	const validNote = {
		id: '2db41b4b-17d3-4aba-ae70-b34ef69ae306',
		title: 'Draft',
		content: 'body',
		pinned: false,
		archived: false,
		createdAt: '2026-08-20T00:00:00.000Z',
		updatedAt: '2026-08-20T00:00:00.000Z',
		accessedAt: '2026-08-20T00:00:00.000Z',
		folderId: null,
	};
	expect(normalizeNotePage({ items: [validNote], page: 1, pageSize: 50, total: 1, hasMore: false })).toMatchObject({
		items: [{ title: 'Draft' }],
		total: 1,
	});
	expect(normalizeNotePage({ items: [validNote], page: 0, pageSize: 50, total: 1, hasMore: false })).toBeNull();
	expect(
		normalizeNotePage({ items: [{ ...validNote, pinned: 'yes' }], page: 1, pageSize: 50, total: 1, hasMore: false }),
	).toBeNull();
	const repeated = Array.from({ length: MAX_NOTE_PAGE_ITEMS + 1 }, () => validNote);
	expect(
		normalizeNotePage({ items: repeated, page: 1, pageSize: 50, total: repeated.length, hasMore: false }),
	).toBeNull();
});

it('enforces the actual UTF-8 JSON request budget for note mutations', () => {
	expect(noteMutationRequestFits({ content: 'a'.repeat(MAX_NOTE_MUTATION_BYTES - 100) })).toBe(true);
	expect(noteMutationRequestFits({ content: 'a'.repeat(MAX_NOTE_MUTATION_BYTES) })).toBe(false);
	// UTF-16 character counts alone undercount non-ASCII request bytes.
	expect(noteMutationRequestFits({ content: '😀'.repeat(600_000) })).toBe(false);
	expect(
		noteMutationRequestFits({
			title: 'x'.repeat(200),
			content: 'a'.repeat(MAX_NOTE_MUTATION_BYTES - 100),
			expectedUpdatedAt: '2026-08-20T00:00:00.000Z',
		}),
	).toBe(false);
});

it('bounds restored outbox entries and keeps the newest mutations', async () => {
	const { MAX_NOTE_OUTBOX_ENTRIES, parseStoredNoteOutbox } = await import('./outbox');
	const entries = Array.from({ length: MAX_NOTE_OUTBOX_ENTRIES + 5 }, (_, index) => ({
		id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		changes: { title: `Draft ${index}` },
		expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
		updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString(),
		attempts: 0,
		nextAttemptAt: 0,
	}));
	const restored = parseStoredNoteOutbox(JSON.stringify(entries));
	expect(restored).toHaveLength(MAX_NOTE_OUTBOX_ENTRIES);
	expect(restored[0].changes.title).toBe(`Draft ${entries.length - 1}`);
	expect(restored.some((item) => item.changes.title === 'Draft 0')).toBe(false);
});

it('keeps the newest recoverable draft when the input exceeds the persistence byte budget', async () => {
	const stored = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => stored.set(key, value),
		removeItem: (key: string) => stored.delete(key),
	});
	const { MAX_NOTE_OUTBOX_CHARACTERS, NOTE_OUTBOX_KEY, noteOutbox, parseStoredNoteOutbox, persistNoteOutbox } =
		await import('./outbox');
	const entries = [0, 1, 2].map((index) => ({
		id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		changes: { content: `${index}${'x'.repeat(2_097_000 - 1)}` },
		expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
		updatedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
		attempts: 0,
		nextAttemptAt: 0,
	}));
	const serialized = JSON.stringify(entries);
	expect(serialized.length).toBeGreaterThan(MAX_NOTE_OUTBOX_CHARACTERS);
	const restored = parseStoredNoteOutbox(serialized);
	expect(restored).toHaveLength(1);
	expect(restored[0]?.id).toBe(entries[2]?.id);

	noteOutbox.clear();
	for (const entry of entries) noteOutbox.set(entry.id, entry);
	persistNoteOutbox(true);
	expect(noteOutbox.size).toBe(entries.length);
	expect(JSON.parse(stored.get(NOTE_OUTBOX_KEY) ?? '[]')[0].id).toBe(entries[2]?.id);
	// Once the newest draft syncs, previously omitted drafts become recoverable.
	noteOutbox.delete(entries[2]!.id);
	persistNoteOutbox(true);
	expect(JSON.parse(stored.get(NOTE_OUTBOX_KEY) ?? '[]')[0].id).toBe(entries[1]?.id);
	noteOutbox.clear();
});

it('preserves every live draft when the browser only has quota for one recovery entry', async () => {
	const stored = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => {
			if (JSON.parse(value).length > 1) throw new DOMException('Full', 'QuotaExceededError');
			stored.set(key, value);
		},
		removeItem: (key: string) => stored.delete(key),
	});
	const { NOTE_OUTBOX_KEY, noteOutbox, persistNoteOutbox } = await import('./outbox');
	noteOutbox.clear();
	const entries = [0, 1, 2].map((index) => ({
		id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
		changes: { content: `draft ${index}` },
		expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
		updatedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
		attempts: 0,
		nextAttemptAt: 0,
	}));
	for (const entry of entries) noteOutbox.set(entry.id, entry);
	persistNoteOutbox(true);
	expect(noteOutbox.size).toBe(3);
	expect(JSON.parse(stored.get(NOTE_OUTBOX_KEY)!)).toEqual([entries[2]]);
	noteOutbox.delete(entries[2]!.id);
	persistNoteOutbox(true);
	expect(JSON.parse(stored.get(NOTE_OUTBOX_KEY)!)).toEqual([entries[1]]);
	noteOutbox.clear();
});
