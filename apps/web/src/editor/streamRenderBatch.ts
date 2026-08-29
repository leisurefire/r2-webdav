export interface StreamRenderBatch {
	update: (value: string) => void;
	flush: () => void;
	cancel: () => void;
}

/** Coalesce token updates into one expensive Markdown render per animation frame. */
export function createStreamRenderBatch(
	render: (value: string) => void,
	schedule: (callback: FrameRequestCallback) => number = (callback) =>
		window.setTimeout(() => callback(performance.now()), 80),
	cancelScheduled: (handle: number) => void = (handle) => window.clearTimeout(handle),
): StreamRenderBatch {
	let value = '';
	let lastRendered: string | undefined;
	let handle: number | null = null;
	const paint = () => {
		handle = null;
		if (value === lastRendered) return;
		lastRendered = value;
		render(value);
	};
	return {
		update(next) {
			value = next;
			if (handle === null) handle = schedule(paint);
		},
		flush() {
			if (handle !== null) cancelScheduled(handle);
			handle = null;
			paint();
		},
		cancel() {
			if (handle !== null) cancelScheduled(handle);
			handle = null;
		},
	};
}
