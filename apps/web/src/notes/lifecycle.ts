import { flushAllNoteCommits, hasUnsyncedNoteChanges } from './commits';

/** Flush recovery data synchronously, then let the commit queue finish online. */
export function installNoteSaveLifecycle(): () => void {
	const flush = () => {
		if (hasUnsyncedNoteChanges()) void flushAllNoteCommits();
	};
	const visibility = () => {
		if (document.visibilityState === 'hidden' || hasUnsyncedNoteChanges()) flush();
	};
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!hasUnsyncedNoteChanges()) return;
		flush();
		event.preventDefault();
		event.returnValue = '';
	};
	document.addEventListener('visibilitychange', visibility);
	window.addEventListener('pagehide', flush);
	window.addEventListener('online', flush);
	window.addEventListener('beforeunload', beforeUnload);
	return () => {
		document.removeEventListener('visibilitychange', visibility);
		window.removeEventListener('pagehide', flush);
		window.removeEventListener('online', flush);
		window.removeEventListener('beforeunload', beforeUnload);
	};
}
