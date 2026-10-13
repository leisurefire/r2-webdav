import './styles.css';
import './styles/tokens.css';
import './styles/components.css';
import './styles/tree.css';
import './styles/responsive.css';
import './styles/commands.css';
import './styles/desktop.css';
import {
	initializeDesktop,
	installDesktopCloseGuard,
	installDesktopSessionSync,
	isDesktop,
	showDesktop,
} from './platform/desktop';
import { installDesktopChrome } from './platform/desktopChrome';
import { initializeSettingsSync, isSettingsWindow, parseSettingsTab } from './platform/desktopSettings';
import { handleDesktopSessionEnd, hasSession, listenForSessionLifecycle } from './api/client';
import { confirmAction, pageFromPath, registerBeforeLogout, registerRender, shell } from './shell';
import { locale } from './i18n';
import { installViewportSync } from './ui/viewport';
import { clearAccountLocalData } from './utils/storage';
import { installSessionEndHandling } from './sessionLifecycle';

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

async function initializeApplication(): Promise<void> {
	await initializeDesktop();
	installViewportSync();
	if (isSettingsWindow) {
		await installDesktopChrome('settings');
		const { renderSettingsWindow } = await import('./pages/settings');
		await renderSettingsWindow(parseSettingsTab(new URLSearchParams(location.search).get('tab')));
		return;
	}
	if (isDesktop && new URLSearchParams(location.search).get('desktopWindow') === 'shortcuts') {
		await installDesktopChrome('shortcuts');
		const { renderShortcutWindow } = await import('./ui/commands');
		await renderShortcutWindow();
		return;
	}
	await installDesktopChrome();
	// Auxiliary windows never install note save/navigation listeners or load their state.
	const [commits, lifecycle, navigation, commands] = await Promise.all([
		import('./notes/commits'),
		import('./notes/lifecycle'),
		import('./notes/navigation'),
		import('./ui/commands'),
	]);
	const { flushAllNoteCommits, hasUnsyncedNoteChanges, prepareNotesForSessionEnd, resumeNotesForSession } = commits;
	registerRender(render);
	registerBeforeLogout(async () => {
		await flushAllNoteCommits();
		prepareNotesForSessionEnd();
	});
	commands.installCommandSystem();
	document.addEventListener('truespace:open-settings', () => void openSettings().catch(console.error));
	installSessionEndHandling({
		listen: listenForSessionLifecycle,
		prepare: prepareNotesForSessionEnd,
		resume: resumeNotesForSession,
		clear: clearAccountLocalData,
		redirect: () => location.replace('/login'),
	});
	if (isDesktop) {
		const stopSessionSync = await installDesktopSessionSync(handleDesktopSessionEnd);
		addEventListener('pagehide', stopSessionSync, { once: true });
		const stopSync = initializeSettingsSync({
			onLocaleChange: async () => {
				await flushAllNoteCommits();
				if (hasSession() && location.pathname !== '/login') shell(pageFromPath());
				await render();
			},
		});
		addEventListener('pagehide', stopSync, { once: true });
	}
	navigation.installNoteNavigation(render);
	lifecycle.installNoteSaveLifecycle();
	await installDesktopCloseGuard(async () => {
		await flushAllNoteCommits();
		if (!hasUnsyncedNoteChanges()) return true;
		return confirmAction(
			locale === 'zh' ? '仍有未同步的笔记' : 'Notes have not finished syncing',
			locale === 'zh'
				? '部分笔记尚未同步。关闭后可尝试从本地草稿恢复，仍要关闭吗？'
				: 'Some notes have not synced. Local drafts may be available on restart. Close the window?',
			locale === 'zh' ? '关闭' : 'Close',
		);
	});
	await render();
}

void initializeApplication()
	.catch((error: unknown) => {
		console.error('Application startup failed', error);
		const message = document.createElement('p');
		message.setAttribute('role', 'alert');
		message.textContent = error instanceof Error ? error.message : 'TrueSpace could not start';
		document.querySelector('#app')?.replaceChildren(message);
	})
	.finally(showDesktop);
