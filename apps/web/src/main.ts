import './styles.css';
import './styles/tokens.css';
import './styles/components.css';
import './styles/tree.css';
import './styles/responsive.css';
import './styles/commands.css';
import { hasSession, listenForSessionLifecycle } from './api/client';
import { pageFromPath, registerBeforeLogout, registerRender } from './shell';
import { installCommandSystem } from './ui/commands';
import { installViewportSync, MOBILE_VIEWPORT_QUERY } from './ui/viewport';
import {
	flushAllNoteCommits,
	hasUnsyncedNoteChanges,
	prepareNotesForSessionEnd,
	resumeNotesForSession,
} from './notes/commits';
import { clearAccountLocalData } from './utils/storage';
import { installSessionEndHandling } from './sessionLifecycle';
import {
	flushMobileNote,
	mobileNoteDialogOpen,
	mobileNoteId,
	notesData,
	setFlushMobileNote,
	setMobileNoteDialogOpen,
	setMobileNoteId,
} from './notes/store';

const pageRenderers = {
	files: async () => (await import('./pages/files')).renderFiles,
	calendar: async () => (await import('./pages/calendar')).renderCalendar,
	notes: async () => (await import('./notes/page')).renderNotes,
	links: async () => (await import('./pages/bookmarks')).renderLinks,
} satisfies Record<'files' | 'calendar' | 'notes' | 'links', () => Promise<() => Promise<void>>>;

let renderRequest = 0;

async function openSettings(tab?: 'connection' | 'devices'): Promise<void> {
	const { openSettingsModal } = await import('./pages/settings');
	if (!hasSession()) return;
	await openSettingsModal(tab);
}

async function render(): Promise<void> {
	const request = ++renderRequest;
	if (location.pathname === '/login' || !hasSession()) {
		if (location.pathname !== '/login') history.replaceState({}, '', '/login');
		const { renderLogin } = await import('./pages/login');
		if (request === renderRequest) renderLogin();
		return;
	}
	const legacySettingsTab =
		location.pathname === '/devices' ? 'devices' : location.pathname === '/settings' ? 'connection' : null;
	if (legacySettingsTab) history.replaceState({}, '', '/files');
	const page = pageFromPath();
	if (
		location.pathname === '/' ||
		(!['/files', '/calendar', '/notes', '/links', '/devices', '/settings'].includes(location.pathname) &&
			!/^\/notes\/[^/]+$/.test(location.pathname))
	)
		history.replaceState({}, '', `/${page}`);
	const loadRenderer = pageRenderers[page as keyof typeof pageRenderers] ?? pageRenderers.links;
	const renderer = await loadRenderer();
	if (request !== renderRequest || !hasSession()) return;
	await renderer();
	if (legacySettingsTab && request === renderRequest) await openSettings(legacySettingsTab);
}

registerRender(render);
registerBeforeLogout(async () => {
	await flushAllNoteCommits();
	prepareNotesForSessionEnd();
});
installViewportSync();
installCommandSystem();
document.addEventListener('truespace:open-settings', () => void openSettings());

installSessionEndHandling({
	listen: listenForSessionLifecycle,
	prepare: prepareNotesForSessionEnd,
	resume: resumeNotesForSession,
	clear: clearAccountLocalData,
	redirect: () => location.replace('/login'),
});

const mobileNoteViewport = matchMedia(MOBILE_VIEWPORT_QUERY);
let mobileNoteViewportExitPending = false;

// A modal dialog stays in the browser's top layer even after desktop CSS hides it.
// Leave the mobile history entry when the viewport grows so popstate can close it
// and restore the interactive desktop editor.
mobileNoteViewport.addEventListener('change', (event) => {
	if (event.matches || !mobileNoteDialogOpen || mobileNoteViewportExitPending) return;
	mobileNoteViewportExitPending = true;
	history.back();
});

window.addEventListener('popstate', () => {
	const bottomSheet = document.querySelector<HTMLElement>('.bottom-sheet');
	if (bottomSheet) {
		bottomSheet.dispatchEvent(new CustomEvent('r2:close-bottom-sheet'));
		if (!mobileNoteViewport.matches && mobileNoteDialogOpen) history.back();
		return;
	}
	if (mobileNoteDialogOpen) {
		mobileNoteViewportExitPending = false;
		setMobileNoteDialogOpen(false);
		const dialog = document.querySelector<HTMLDialogElement>('#note-dialog[open]');
		const flush = flushMobileNote;
		const selectedId = mobileNoteId;
		setFlushMobileNote(null);
		setMobileNoteId(undefined);
		void (async () => {
			await flush?.();
			dialog?.close();
			if (pageFromPath() === 'notes' && notesData) {
				const { paintNotes } = await import('./notes/page');
				paintNotes(notesData, selectedId);
			}
		})();
		return;
	}
	void render();
});
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'hidden') void flushAllNoteCommits();
});
window.addEventListener('pagehide', () => void flushAllNoteCommits());
window.addEventListener('beforeunload', (event) => {
	if (!hasUnsyncedNoteChanges()) return;
	// Nudge the browser to confirm leaving while creates/edits/deletes are still syncing.
	void flushAllNoteCommits();
	event.preventDefault();
	event.returnValue = '';
});
void render();
