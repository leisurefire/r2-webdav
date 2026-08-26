import type { SessionLifecycleListener } from './api/client';

interface SessionEndHandling {
	listen: (listener: SessionLifecycleListener) => () => void;
	prepare: () => void;
	clear: () => Promise<void>;
	redirect: () => void;
}

/** Handle each authenticated session end once, resetting the guard when a new session starts. */
export function installSessionEndHandling({ listen, prepare, clear, redirect }: SessionEndHandling): () => void {
	let sessionEndHandled = false;
	return listen({
		started: () => {
			sessionEndHandled = false;
		},
		ended: () => {
			if (sessionEndHandled) return;
			sessionEndHandled = true;
			prepare();
			void clear().finally(redirect);
		},
	});
}
