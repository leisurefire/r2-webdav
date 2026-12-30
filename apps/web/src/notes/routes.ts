import { MOBILE_VIEWPORT_QUERY } from '../ui/viewport';

export function noteIdFromPath(): string | undefined {
	if (!location.pathname.startsWith('/notes/')) return undefined;
	try {
		const value = decodeURIComponent(location.pathname.slice('/notes/'.length).split('/')[0] ?? '').trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

function notePath(id: string): string {
	return `/notes/${encodeURIComponent(id)}`;
}

export function visitNote(id: string): string {
	const path = notePath(id);
	if (location.pathname !== path) {
		const mobile = matchMedia(MOBILE_VIEWPORT_QUERY).matches;
		history.pushState(mobile ? { noteDialog: id } : {}, '', path);
	}
	return path;
}

/** One entry represents the editor. A direct link needs a list entry beneath it. */
export function ensureMobileNoteRoute(id: string): void {
	const direct = noteIdFromPath() === id;
	if (direct && history.state?.noteDialog === id) return;
	const target = direct ? location.href : notePath(id);
	if (direct) history.replaceState({}, '', '/notes');
	history.pushState({ noteDialog: id }, '', target);
}
