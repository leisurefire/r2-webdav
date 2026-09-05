/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import { mountBottomSheet } from './bottomSheet';

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function setupSheet() {
	vi.useFakeTimers();
	vi.stubGlobal('matchMedia', () => ({ matches: true }));
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 0;
	vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
		const id = ++nextFrame;
		frames.set(id, callback);
		return id;
	});
	vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
	document.body.innerHTML =
		'<button id="opener">Open</button><section id="panel"><input></section><button id="destination">Next</button>';
	document.querySelector<HTMLElement>('#opener')!.focus();
	return { panel: document.querySelector<HTMLElement>('#panel')!, frames };
}

it('cancels pending focus, keyboard timers and viewport work when destroyed', () => {
	const { panel, frames } = setupSheet();
	const onClose = vi.fn();
	const handle = mountBottomSheet(panel, onClose);
	panel.querySelector('input')!.focus();
	const destination = document.querySelector<HTMLElement>('#destination')!;
	destination.focus();
	handle.destroy();
	vi.runAllTimers();
	expect(frames.size).toBe(0);
	expect(document.activeElement).toBe(destination);
	expect(panel.style.getPropertyValue('--bottom-sheet-viewport-height')).toBe('');
	handle.requestClose();
	expect(onClose).not.toHaveBeenCalled();
});

it('cleans up a disconnected panel even when its owner only clears state', async () => {
	const { panel, frames } = setupSheet();
	const onClose = vi.fn();
	mountBottomSheet(panel, onClose);
	panel.remove();
	await Promise.resolve();
	expect(onClose).toHaveBeenCalledOnce();
	expect(document.querySelector('.bottom-sheet-backdrop')).toBeNull();
	expect(frames.size).toBe(0);
	window.dispatchEvent(new Event('resize'));
	expect(frames.size).toBe(0);
});
