import { expect, it, vi } from 'vitest';
import type { SessionLifecycleListener } from './api/client';
import { installSessionEndHandling } from './sessionLifecycle';

it('redirects after failed cleanup without leaving a rejected background promise', async () => {
	let lifecycle: SessionLifecycleListener | undefined;
	const redirect = vi.fn();
	installSessionEndHandling({
		listen: (listener) => {
			lifecycle = listener;
			return () => {};
		},
		prepare: vi.fn(),
		clear: () => Promise.reject(new Error('Storage unavailable')),
		redirect,
	});
	lifecycle?.ended?.();
	await vi.waitFor(() => expect(redirect).toHaveBeenCalledOnce());
});

it('does not redirect a new session after an older cleanup completes', async () => {
	let lifecycle: SessionLifecycleListener | undefined;
	let finishCleanup!: () => void;
	const redirect = vi.fn();
	const resume = vi.fn();
	installSessionEndHandling({
		listen: (listener) => {
			lifecycle = listener;
			return () => {};
		},
		prepare: vi.fn(),
		resume,
		clear: () =>
			new Promise<void>((resolve) => {
				finishCleanup = resolve;
			}),
		redirect,
	});
	lifecycle?.ended?.();
	lifecycle?.started?.();
	expect(resume).toHaveBeenCalledOnce();
	finishCleanup();
	await Promise.resolve();
	expect(redirect).not.toHaveBeenCalled();
});

it('cleans up and redirects again when a later session ends in another tab', async () => {
	let lifecycle: SessionLifecycleListener | undefined;
	const prepare = vi.fn();
	const clear = vi.fn(() => Promise.resolve());
	const redirect = vi.fn();

	installSessionEndHandling({
		listen: (listener) => {
			lifecycle = listener;
			return () => {};
		},
		prepare,
		clear,
		redirect,
	});

	lifecycle?.ended?.();
	lifecycle?.ended?.();
	await vi.waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(clear).toHaveBeenCalledTimes(1);

	lifecycle?.started?.();
	lifecycle?.ended?.();
	await vi.waitFor(() => expect(redirect).toHaveBeenCalledTimes(2));
	expect(prepare).toHaveBeenCalledTimes(2);
	expect(clear).toHaveBeenCalledTimes(2);
});
