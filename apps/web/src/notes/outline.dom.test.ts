/** @vitest-environment jsdom */
import type { EditorView } from '@codemirror/view';
import { expect, it, vi } from 'vitest';
import { mountNoteOutline } from './outline';

it('keeps outline nodes while updating positions and uses logarithmic lookups on scroll', () => {
	const outline = document.createElement('aside');
	const compose = document.createElement('section');
	const scrollDOM = document.createElement('div');
	const lineBlockAt = vi.fn((from: number) => ({ top: from }));
	const handle = mountNoteOutline({
		compose,
		outline,
		view: { scrollDOM, lineBlockAt } as unknown as EditorView,
		locale: 'en',
		scrollToHeading: vi.fn(),
	});
	const headings = Array.from({ length: 128 }, (_, i) => ({
		id: 'h' + i,
		level: 2,
		text: 'Heading ' + i,
		from: i * 100,
	}));
	handle.update(headings);
	const first = outline.querySelector('.note-outline-mark');
	handle.update(headings.map((item) => ({ ...item, from: item.from + 100 })));
	expect(outline.querySelector('.note-outline-mark')).toBe(first);
	lineBlockAt.mockClear();
	scrollDOM.scrollTop = 10000;
	scrollDOM.dispatchEvent(new Event('scroll'));
	expect(lineBlockAt.mock.calls.length).toBeLessThanOrEqual(8);
	expect(outline.querySelector<HTMLElement>('.note-outline-mark.active')?.dataset.headingId).toBe('h99');
	handle.update([]);
	expect(outline.childElementCount).toBe(0);
	handle.destroy();
});
