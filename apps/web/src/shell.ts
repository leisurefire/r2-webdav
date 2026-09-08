import {
	Archive,
	ArrowUp,
	Bookmark,
	Bold,
	CalendarDays,
	CalendarCheck2,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	CircleAlert,
	Cloud,
	CodeXml,
	Copy,
	Database,
	Download,
	EyeOff,
	File,
	FileDown,
	FileQuestion,
	FileText,
	Film,
	Flag,
	Folder,
	FolderInput,
	FolderMinus,
	FolderOpen,
	FolderPlus,
	Image,
	Info,
	Inbox,
	Italic,
	Keyboard,
	Languages,
	Laptop,
	LayoutGrid,
	List,
	ListCollapse,
	ListOrdered,
	LoaderCircle,
	LogOut,
	Maximize2,
	MapPin,
	MessageCirclePlus,
	MessageCircleQuestion,
	MoonStar,
	Music,
	MoreHorizontal,
	PanelLeft,
	PanelLeftClose,
	PanelLeftOpen,
	Pencil,
	PencilLine,
	Pin,
	PinOff,
	Plus,
	Quote,
	RefreshCw,
	RotateCcw,
	Save,
	Search,
	Settings,
	ShieldCheck,
	Sigma,
	SlidersHorizontal,
	SortAsc,
	Smartphone,
	Sparkles,
	Square,
	StickyNote,
	Trash2,
	Upload,
	User,
	WandSparkles,
	MessageCircle,
	Code,
	X,
	XCircle,
	createIcons,
} from 'lucide';
import { openConfirmDialog } from './ui/dialogs';
import { api, ApiError } from './api/client';
import { isTestSession } from './api/localTestAccount';
import { locale, t } from './i18n';
import {
	brandMarkup,
	controlButtonMarkup,
	iconButtonMarkup,
	iconMarkup,
	menuItemMarkup,
	loadingStateMarkup,
	navigationButtonMarkup,
} from './ui/markup';
import { enhanceCollectionTrees } from './ui/tree';
import { onDisconnect } from './ui/lifecycle';
import { MOBILE_VIEWPORT_QUERY } from './ui/viewport';
import { tryGetLocalStorage, trySetLocalStorage } from './utils/storage';

export { html } from './ui/markup';

export type Page = 'files' | 'calendar' | 'notes' | 'links';
export const app = document.querySelector<HTMLDivElement>('#app')!;
export let sidebarCollapsed = tryGetLocalStorage('r2_sidebar_collapsed') === '1';

export function refreshIcons(): void {
	createIcons({
		icons: {
			Archive,
			ArrowUp,
			Bookmark,
			Bold,
			CalendarDays,
			CalendarCheck2,
			Check,
			ChevronDown,
			ChevronLeft,
			ChevronRight,
			ChevronUp,
			CircleAlert,
			Cloud,
			CodeXml,
			Copy,
			Database,
			Download,
			EyeOff,
			File,
			FileDown,
			FileQuestion,
			FileText,
			Film,
			Flag,
			Folder,
			FolderInput,
			FolderMinus,
			FolderOpen,
			FolderPlus,
			Image,
			Info,
			Inbox,
			Italic,
			Keyboard,
			Languages,
			Laptop,
			LayoutGrid,
			List,
			ListCollapse,
			ListOrdered,
			LoaderCircle,
			LogOut,
			Maximize2,
			MapPin,
			MessageCirclePlus,
			MessageCircleQuestion,
			MoonStar,
			Music,
			MoreHorizontal,
			PanelLeft,
			PanelLeftClose,
			PanelLeftOpen,
			Pencil,
			PencilLine,
			Pin,
			PinOff,
			Plus,
			Quote,
			RefreshCw,
			RotateCcw,
			Save,
			Search,
			Settings,
			ShieldCheck,
			Sigma,
			SlidersHorizontal,
			SortAsc,
			Smartphone,
			Sparkles,
			Square,
			StickyNote,
			Trash2,
			Upload,
			User,
			WandSparkles,
			MessageCircle,
			Code,
			X,
			XCircle,
		},
	});
	enhanceCollectionTrees();
}

const toastQueue: string[] = [];
const MAX_TOAST_QUEUE = 5;
let toastVisible = false;

function showNextToast(): void {
	if (toastVisible) return;
	const message = toastQueue.shift();
	if (!message) return;
	toastVisible = true;
	const node = document.createElement('div');
	node.className = 'toast';
	node.textContent = message;
	node.setAttribute('role', 'status');
	node.setAttribute('aria-live', 'polite');
	document.body.append(node);
	let finished = false;
	let unregisterDisconnect = () => {};
	const finish = () => {
		if (finished) return;
		finished = true;
		window.clearTimeout(timer);
		unregisterDisconnect();
		node.remove();
		toastVisible = false;
		showNextToast();
	};
	const timer = window.setTimeout(finish, 3200);
	unregisterDisconnect = onDisconnect(node, finish);
}

export function toast(message: string): void {
	if (!message || toastQueue.at(-1) === message || document.querySelector('.toast')?.textContent === message) return;
	while (toastQueue.length >= MAX_TOAST_QUEUE) toastQueue.shift();
	toastQueue.push(message);
	showNextToast();
}

export function errorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : 'Something went wrong';
	if (
		(error instanceof ApiError && error.code === 'NETWORK_ERROR') ||
		/failed to fetch|network request failed|networkerror|load failed/i.test(message)
	) {
		return locale === 'zh'
			? '网络请求失败，请检查网络连接后重试。'
			: 'Network request failed. Check your connection and try again.';
	}
	return message;
}

export function loadingMarkup(compact = false): string {
	return loadingStateMarkup(t('loading'), compact);
}

export function pageFromPath(): Page {
	const page = location.pathname.replace(/^\//, '').split('/')[0] as Page;
	return ['files', 'calendar', 'notes', 'links'].includes(page) ? page : 'files';
}

export function navigate(path: string): void {
	history.pushState({}, '', path);
	void render();
}

export function shell(page: Page, content = loadingMarkup()): void {
	const pageLabel = t(page);
	const accountMenuLabel = locale === 'zh' ? '账户菜单' : 'Account menu';
	document.title = `${pageLabel} · TrueSpace`;
	const sidebarLabel = sidebarCollapsed
		? locale === 'zh'
			? '展开侧栏'
			: 'Expand sidebar'
		: locale === 'zh'
			? '折叠侧栏'
			: 'Collapse sidebar';
	const brandMenuButton = controlButtonMarkup({
		content: `${brandMarkup({ logoClassName: 'shell-brand-logo' })}${iconMarkup('chevron-down', 'brand-chevron')}`,
		className: 'brand brand-menu-button',
		label: `TrueSpace · ${accountMenuLabel}`,
		attributes: {
			id: 'brand-menu-toggle',
			'aria-expanded': false,
			'aria-haspopup': 'menu',
		},
	});
	app.innerHTML = `<a class="skip-link" href="#main-content">${locale === 'zh' ? '跳到主要内容' : 'Skip to main content'}</a><div class="app-shell page-entering ${sidebarCollapsed ? 'sidebar-collapsed' : ''}" data-page="${page}">
		<aside class="sidebar workspace-rail workspace-rail-left">
			<div class="sidebar-head">
				<div class="account-menu-wrap brand-menu-wrap">
					<div class="account-popover" id="account-popover" role="menu" aria-label="${locale === 'zh' ? '账户' : 'Account'}" hidden>
						${menuItemMarkup({ label: t('settings'), icon: 'settings', attributes: { 'data-settings-open': true, 'data-command-id': 'global.settings' } })}
						${menuItemMarkup({ label: locale === 'zh' ? '快捷键' : 'Keyboard shortcuts', icon: 'keyboard', attributes: { 'data-shortcuts-open': true, 'data-command-id': 'global.shortcuts' } })}
					${menuItemMarkup({ label: t('about'), icon: 'info', attributes: { 'data-about-open': true } })}
						<div class="account-menu-separator"></div>
						${menuItemMarkup({ label: t('logout'), icon: 'log-out', className: 'account-logout', attributes: { id: 'account-logout' } })}
					</div>
					${brandMenuButton}
				</div>
				${iconButtonMarkup({ icon: sidebarCollapsed ? 'panel-left-open' : 'panel-left-close', label: sidebarLabel, className: 'sidebar-toggle', attributes: { id: 'sidebar-toggle' } })}
				${iconButtonMarkup({ icon: 'more-horizontal', label: accountMenuLabel, className: 'mobile-account-toggle', attributes: { id: 'mobile-account-toggle', 'aria-expanded': false, 'aria-haspopup': 'menu' } })}
			</div>
			<nav class="nav" aria-label="${locale === 'zh' ? '主导航' : 'Primary navigation'}">
				${navigationButtonMarkup({ label: t('files'), icon: 'folder', path: '/files', active: page === 'files' })}
				${navigationButtonMarkup({ label: t('calendar'), icon: 'calendar-days', path: '/calendar', active: page === 'calendar' })}
				${navigationButtonMarkup({ label: t('notes'), icon: 'sticky-note', path: '/notes', active: page === 'notes' })}
				${navigationButtonMarkup({ label: t('links'), icon: 'bookmark', path: '/links', active: page === 'links' })}
			</nav>
			<section class="sidebar-context" id="sidebar-context" aria-live="polite"></section>
		</aside>
		<main class="workspace" id="main-content" tabindex="-1" aria-labelledby="page-heading"><h1 class="visually-hidden" id="page-heading">${pageLabel}</h1><div class="content" id="page-content">${content}</div></main>
	</div>`;
	const cachedElements = {
		settingsOpen: document.querySelector('[data-settings-open]'),
		shortcutsOpen: document.querySelector('[data-shortcuts-open]'),
		aboutOpen: document.querySelector('[data-about-open]'),
		accountPopover: document.querySelector<HTMLElement>('#account-popover'),
		brandAccountToggle: document.querySelector<HTMLButtonElement>('#brand-menu-toggle'),
		mobileAccountToggle: document.querySelector<HTMLButtonElement>('#mobile-account-toggle'),
		accountWrap: document.querySelector<HTMLElement>('.brand-menu-wrap'),
		accountLogout: document.querySelector('#account-logout'),
		sidebarToggle: document.querySelector<HTMLButtonElement>('#sidebar-toggle'),
		appShell: document.querySelector<HTMLElement>('.app-shell'),
	};

	document
		.querySelectorAll<HTMLElement>('[data-route]')
		.forEach((item) => item.addEventListener('click', () => navigate(item.dataset.route!)));
	cachedElements.settingsOpen?.addEventListener('click', () => {
		document.dispatchEvent(new CustomEvent('truespace:open-settings'));
	});
	cachedElements.shortcutsOpen?.addEventListener('click', () => {
		document.dispatchEvent(new CustomEvent('truespace:open-shortcuts'));
	});
	cachedElements.aboutOpen?.addEventListener('click', () => {
		location.assign('/about/');
	});
	const { accountPopover, brandAccountToggle, mobileAccountToggle, accountWrap } = cachedElements;
	const mobileViewport = matchMedia(MOBILE_VIEWPORT_QUERY);
	const accountToggles = [brandAccountToggle, mobileAccountToggle].filter((item) => item !== null);
	const accountItems = () =>
		[...(accountPopover?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].filter(
			(item) => !item.disabled,
		);
	let activeAccountToggle: HTMLButtonElement | null = null;
	const closeAccountMenu = () => {
		document.removeEventListener('click', closeAccountMenu);
		if (accountPopover) accountPopover.hidden = true;
		accountToggles.forEach((toggle) => toggle.setAttribute('aria-expanded', 'false'));
		accountWrap?.classList.remove('open');
	};
	const syncBrandAccountToggle = () => {
		if (!brandAccountToggle) return;
		brandAccountToggle.disabled = mobileViewport.matches;
		brandAccountToggle.tabIndex = mobileViewport.matches ? -1 : 0;
		brandAccountToggle.toggleAttribute('aria-hidden', mobileViewport.matches);
	};
	const closeAccountMenuForViewport = () => {
		const wasOpen = accountPopover ? !accountPopover.hidden : false;
		closeAccountMenu();
		activeAccountToggle = null;
		syncBrandAccountToggle();
		if (wasOpen) (mobileViewport.matches ? mobileAccountToggle : brandAccountToggle)?.focus();
	};
	syncBrandAccountToggle();
	mobileViewport.addEventListener?.('change', closeAccountMenuForViewport);
	const { appShell, accountLogout, sidebarToggle } = cachedElements;
	if (appShell)
		onDisconnect(appShell, () => {
			closeAccountMenu();
			mobileViewport.removeEventListener?.('change', closeAccountMenuForViewport);
		});
	accountToggles.forEach((accountToggle) =>
		accountToggle.addEventListener('click', (event) => {
			event.stopPropagation();
			const opening = accountPopover?.hidden ?? false;
			if (opening) activeAccountToggle = accountToggle;
			if (accountPopover) accountPopover.hidden = !opening;
			accountToggles.forEach((toggle) => toggle.setAttribute('aria-expanded', String(opening)));
			accountWrap?.classList.toggle('open', opening);
			if (opening && event.detail === 0) accountItems()[0]?.focus();
			if (opening) document.addEventListener('click', closeAccountMenu);
			else closeAccountMenu();
		}),
	);
	accountToggles.forEach((accountToggle) =>
		accountToggle.addEventListener('keydown', (event) => {
			if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
			event.preventDefault();
			if (accountPopover?.hidden) accountToggle.click();
			const items = accountItems();
			items[event.key === 'ArrowUp' ? items.length - 1 : 0]?.focus();
		}),
	);
	accountPopover?.addEventListener('keydown', (event) => {
		const items = accountItems();
		if (event.key === 'Escape') {
			event.preventDefault();
			closeAccountMenu();
			activeAccountToggle?.focus();
			return;
		}
		if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !items.length) return;
		event.preventDefault();
		const current = items.indexOf(document.activeElement as HTMLButtonElement);
		const index =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? items.length - 1
					: (Math.max(0, current) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
		items[index].focus();
	});
	accountLogout?.addEventListener('click', () => void confirmLogout());
	sidebarToggle?.addEventListener('click', () => {
		sidebarCollapsed = !sidebarCollapsed;
		trySetLocalStorage('r2_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
		appShell?.classList.toggle('sidebar-collapsed', sidebarCollapsed);
		const label = sidebarCollapsed
			? locale === 'zh'
				? '展开侧栏'
				: 'Expand sidebar'
			: locale === 'zh'
				? '折叠侧栏'
				: 'Collapse sidebar';
		if (sidebarToggle) {
			sidebarToggle.title = label;
			sidebarToggle.setAttribute('aria-label', label);
			sidebarToggle.innerHTML = iconMarkup(sidebarCollapsed ? 'panel-left-open' : 'panel-left-close');
			refreshIcons();
		}
	});
	refreshIcons();
}

export function sidebarContext(): HTMLElement | null {
	return document.querySelector<HTMLElement>('#sidebar-context');
}

export function closeActionMenus(except?: HTMLElement): void {
	document.querySelectorAll<HTMLElement>('[data-action-menu].open').forEach((menu) => {
		if (menu === except) return;
		menu.classList.remove('open');
		menu.querySelector<HTMLElement>('[data-menu-toggle]')?.setAttribute('aria-expanded', 'false');
	});
}

function menuItems(menu: HTMLElement): HTMLButtonElement[] {
	return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter((item) => !item.disabled);
}

document.addEventListener('click', (event) => {
	const target = event.target instanceof Element ? event.target : null;
	const toggle = target?.closest<HTMLElement>('[data-menu-toggle]');
	if (toggle) {
		event.preventDefault();
		event.stopPropagation();
		const menu = toggle.closest<HTMLElement>('[data-action-menu]');
		if (!menu) return;
		const opening = !menu.classList.contains('open');
		closeActionMenus(menu);
		menu.classList.toggle('open', opening);
		toggle.setAttribute('aria-expanded', String(opening));
		if (opening && event instanceof MouseEvent && event.detail === 0) menuItems(menu)[0]?.focus();
		return;
	}
	closeActionMenus();
});

document.addEventListener('keydown', (event) => {
	const target = event.target instanceof Element ? event.target : null;
	const menu = target?.closest<HTMLElement>('[data-action-menu].open');
	if (event.key === 'Escape') {
		const toggle = menu?.querySelector<HTMLElement>('[data-menu-toggle]');
		closeActionMenus();
		toggle?.focus();
		return;
	}
	if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
	const items = menuItems(menu);
	if (!items.length) return;
	event.preventDefault();
	const current = items.indexOf(document.activeElement as HTMLButtonElement);
	const index =
		event.key === 'Home'
			? 0
			: event.key === 'End'
				? items.length - 1
				: (Math.max(0, current) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
	items[index].focus();
});

export function confirmAction(
	title: string,
	message: string,
	confirmLabel = locale === 'zh' ? '删除' : 'Delete',
): Promise<boolean> {
	return openConfirmDialog(title, message, confirmLabel, locale === 'zh' ? '取消' : 'Cancel');
}

export async function confirmLogout(): Promise<void> {
	const message = isTestSession()
		? locale === 'zh'
			? '退出后将永久删除此浏览器中的本地测试工作区数据。确定继续吗？'
			: 'Logging out permanently deletes the local test workspace data in this browser. Continue?'
		: t('logoutConfirm');
	if (!(await confirmAction(t('logout'), message, t('logout')))) return;
	await beforeLogout();
	try {
		await api.logout();
	} catch {
		// The local token is cleared by api.logout even when the server cannot be reached.
	} finally {
		location.replace('/login');
	}
}

export type Render = () => Promise<void>;
let renderImpl: Render = async () => {};
let beforeLogout: () => Promise<void> = async () => {};

export function registerBeforeLogout(next: () => Promise<void>): void {
	beforeLogout = next;
}
export function registerRender(next: Render): void {
	renderImpl = next;
}
export async function render(): Promise<void> {
	return renderImpl();
}
