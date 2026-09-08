import './styles.css';
import './styles/tokens.css';
import './styles/components.css';
import './styles/tree.css';
import './styles/responsive.css';
import './styles/commands.css';
import { hasSession, listenForSessionLifecycle } from './api/client';
import { pageFromPath, registerBeforeLogout, registerRender } from './shell';
import { installCommandSystem } from './ui/commands';
import { installViewportSync } from './ui/viewport';
import { flushAllNoteCommits, prepareNotesForSessionEnd, resumeNotesForSession } from './notes/commits';
import { clearAccountLocalData } from './utils/storage';
import { installSessionEndHandling } from './sessionLifecycle';
import { installNoteSaveLifecycle } from './notes/lifecycle';
import { installNoteNavigation } from './notes/navigation';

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

installNoteNavigation(render);
installNoteSaveLifecycle();
void render();
