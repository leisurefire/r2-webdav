import { expect, it, vi } from 'vitest';
import type { SessionLifecycleListener } from './api/client';
import { installSessionEndHandling } from './sessionLifecycle';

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
