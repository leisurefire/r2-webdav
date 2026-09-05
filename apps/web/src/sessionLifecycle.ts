import type { SessionLifecycleListener } from './api/client';

const sessionDataResets = new Set<() => void>();

/** Let lazy page modules release account data without eagerly loading them at login. */
export function registerSessionDataReset(reset: () => void): () => void {
	sessionDataResets.add(reset);
	return () => {
		sessionDataResets.delete(reset);
	};
}

function resetSessionData(): void {
	for (const reset of sessionDataResets) {
		try {
			reset();
		} catch (error) {
			console.error('Session data cleanup failed', error);
		}
	}
}

interface SessionEndHandling {
	listen: (listener: SessionLifecycleListener) => () => void;
	prepare: () => void;
	resume?: () => void;
	clear: () => Promise<void>;
	redirect: () => void;
}

/** Handle each authenticated session end once, resetting the guard when a new session starts. */
export function installSessionEndHandling({
	listen,
	prepare,
	resume,
	clear,
	redirect,
}: SessionEndHandling): () => void {
	let sessionEndHandled = false;
	let generation = 0;
	let disposed = false;
	const stop = listen({
		started: () => {
			generation += 1;
			sessionEndHandled = false;
			resetSessionData();
			resume?.();
		},
		ended: () => {
			if (sessionEndHandled) return;
			sessionEndHandled = true;
			const endedGeneration = generation;
			resetSessionData();
			prepare();
			const finish = () => {
				if (!disposed && generation === endedGeneration) redirect();
			};
			void clear().then(finish, finish);
		},
	});
	return () => {
		disposed = true;
		stop();
	};
}
