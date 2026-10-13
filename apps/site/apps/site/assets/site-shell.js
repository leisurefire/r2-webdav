import { APP_URL } from './site-config.js';

const GITHUB_REPO = 'https://github.com/leisurefire/r2-webdav';

const githubIcon = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .7a11.5 11.5 0 0 0-3.64 22.41c.58.11.79-.25.79-.56v-2.23c-3.22.7-3.9-1.37-3.9-1.37-.52-1.34-1.28-1.7-1.28-1.7-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.57-.29-5.27-1.28-5.27-5.69 0-1.26.45-2.29 1.18-3.1-.12-.29-.51-1.47.11-3.06 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.75 0c2.2-1.49 3.16-1.18 3.16-1.18.62 1.59.23 2.77.11 3.06.74.81 1.18 1.84 1.18 3.1 0 4.42-2.71 5.39-5.29 5.68.42.36.79 1.06.79 2.13v3.28c0 .31.21.68.8.56A11.5 11.5 0 0 0 12 .7Z"/></svg>`;
const appIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;
const menuIcon = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>`;
const closeIcon = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>`;

function parseBase(value) {
	let next = String(value).trim().replace(/\\/g, '/');
	if (!next.startsWith('/')) next = `/${next}`;
	if (next !== '/') next = next.replace(/\/+$/, '');
	if (next !== '/') {
		const segments = next.slice(1).split('/');
		if (
			!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(next) ||
			segments.some((segment) => segment === '.' || segment === '..')
		)
			return null;
	}
	return next === '/' ? '/' : `${next}/`;
}

export function normalizeBase(value, fallback) {
	return parseBase(value || fallback) ?? parseBase(fallback) ?? '/';
}

function detectSiteBase() {
	try {
		const path = new URL(import.meta.url).pathname;
		let match = path.match(/^(.*)\/assets\/site-shell(?:\.[^/]+)?\.js$/i);
		if (match) return match[1];
		match = path.match(/^(.*)\/docs\/assets\/(?:chunks\/)?site-shell[^/]*\.js$/i);
		if (match) return match[1];
	} catch {
		/* use root */
	}
	return '';
}

function resolveSiteBase(value) {
	return normalizeBase(value || detectSiteBase() || '/', '/');
}

function resolveDocsBase(value, siteBase) {
	return normalizeBase(value || `${siteBase}docs/`, '/docs/');
}

export function resolveAppUrl(value, siteBase, origin = 'https://localhost') {
	const configured = String(value || '').trim();
	if (configured) {
		try {
			const url = new URL(configured, origin);
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
			if (configured.startsWith('/') && !configured.startsWith('//')) return `${url.pathname}${url.search}${url.hash}`;
			if (/^https?:\/\//i.test(configured)) return url.href;
		} catch {
			return null;
		}
		return null;
	}

	return siteBase === '/' || siteBase === '/about/' ? '/files' : null;
}

function syncAppLinks(appUrl) {
	document.querySelectorAll('[data-app-link]').forEach((candidate) => {
		if (!(candidate instanceof HTMLAnchorElement)) return;
		if (appUrl) {
			candidate.href = appUrl;
			candidate.hidden = false;
		} else {
			candidate.removeAttribute('href');
			candidate.hidden = true;
		}
	});
}

function normalizePagePath(value) {
	const path = String(value || '/')
		.replace(/\/index\.html$/i, '/')
		.replace(/\.html$/i, '')
		.replace(/\/+$/, '');
	return path || '/';
}

function syncDeviceTheme() {
	const media = window.matchMedia('(prefers-color-scheme: dark)');
	const apply = () => {
		document.documentElement.classList.toggle('dark', media.matches);
		if (media.matches) document.documentElement.setAttribute('data-theme', 'dark');
		else document.documentElement.removeAttribute('data-theme');
	};
	apply();
	media.addEventListener('change', apply);
}

const HTMLElementBase = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};

class SiteNavbar extends HTMLElementBase {
	connectedCallback() {
		if (typeof window === 'undefined') return;
		this.navCleanup?.();
		const docsMode = this.hasAttribute('docs-mode');
		const siteBase = resolveSiteBase(this.getAttribute('site-base'));
		const docsBase = resolveDocsBase(this.getAttribute('docs-base'), siteBase);
		const appUrl = resolveAppUrl(this.getAttribute('app-url') || APP_URL, siteBase, window.location.origin);
		const path = normalizePagePath(window.location.pathname);
		const items = [
			{ label: '介绍', href: siteBase, active: path === normalizePagePath(siteBase) },
			{ label: '文档', href: docsBase, active: path === normalizePagePath(docsBase) },
			{ label: 'Quick Start', href: `${docsBase}quick-start` },
			{ label: 'Deploy', href: `${docsBase}deploy` },
			{ label: '客户端', href: `${docsBase}clients` },
			{ label: 'API', href: `${docsBase}api/server` },
		];
		const links = items
			.map(({ label, href, active: itemActive }) => {
				const active = itemActive ?? path === normalizePagePath(href);
				return `<a href="${href}"${active ? ' class="active" aria-current="page"' : ''}>${label}</a>`;
			})
			.join('');
		const appLink = appUrl
			? `<a class="nav-icon-link" data-app-link title="打开应用" aria-label="打开应用">${appIcon}</a>`
			: '';
		this.innerHTML = `
      <header class="site-header">
        <div class="site-header-inner">
          <a class="site-logo" href="${siteBase}"><img class="brand-mark" src="${siteBase}assets/images/logo.png" alt="" width="26" height="26"><span>TrueSpace</span>${docsMode ? '<span class="site-logo-section">文档</span>' : ''}</a>
          <div class="site-header-end">
            <button class="nav-toggle" type="button" aria-label="打开导航" aria-controls="site-primary-nav" aria-expanded="false">${menuIcon}</button>
            <nav id="site-primary-nav" class="site-nav" aria-label="主导航">
              ${links}
              <div class="nav-social">
                <a class="nav-icon-link" href="${GITHUB_REPO}" title="GitHub" aria-label="GitHub" target="_blank" rel="noopener">${githubIcon}</a>
				${appLink}
              </div>
            </nav>
          </div>
        </div>
      </header>`;
		// Assign URLs through the DOM so query values containing HTML entities stay intact.
		syncAppLinks(appUrl);
		const toggle = this.querySelector('.nav-toggle');
		const nav = this.querySelector('.site-nav');
		if (!toggle || !nav) return;

		const setOpen = (open) => {
			nav.classList.toggle('open', open);
			toggle.setAttribute('aria-expanded', String(open));
			toggle.setAttribute('aria-label', open ? '关闭导航' : '打开导航');
			toggle.innerHTML = open ? closeIcon : menuIcon;
		};
		const onToggle = () => setOpen(!nav.classList.contains('open'));
		const onNavClick = (event) => {
			if (event.target instanceof Element && event.target.closest('a')) setOpen(false);
		};
		const onKeydown = (event) => {
			if (event.key === 'Escape' && nav.classList.contains('open')) {
				setOpen(false);
				toggle.focus();
			}
		};
		const onPointerDown = (event) => {
			if (nav.classList.contains('open') && !this.contains(event.target)) setOpen(false);
		};
		const onResize = () => {
			if (window.innerWidth > 720) setOpen(false);
		};

		toggle.addEventListener('click', onToggle);
		nav.addEventListener('click', onNavClick);
		document.addEventListener('keydown', onKeydown);
		document.addEventListener('pointerdown', onPointerDown);
		window.addEventListener('resize', onResize);
		this.navCleanup = () => {
			toggle.removeEventListener('click', onToggle);
			nav.removeEventListener('click', onNavClick);
			document.removeEventListener('keydown', onKeydown);
			document.removeEventListener('pointerdown', onPointerDown);
			window.removeEventListener('resize', onResize);
		};
	}

	disconnectedCallback() {
		this.navCleanup?.();
		this.navCleanup = undefined;
	}
}

class SiteFooter extends HTMLElementBase {
	connectedCallback() {
		if (typeof window === 'undefined') return;
		const siteBase = resolveSiteBase(this.getAttribute('site-base'));
		const docsBase = resolveDocsBase(this.getAttribute('docs-base'), siteBase);
		this.innerHTML = `
      <footer class="site-footer">
        <div class="container">
          <div class="footer-note">
            <p><strong>TrueSpace</strong> · 把 Cloudflare R2 变成个人文件、日历与知识工作区。</p>
            <p>单用户、自托管；WebDAV/CalDAV 数据保存在 R2，笔记与会话保存在 D1。</p>
          </div>
          <nav class="footer-links" aria-label="页脚导航">
            <a href="${docsBase}quick-start">Quick Start</a>
            <a href="${docsBase}deploy">Deploy</a>
            <a href="${docsBase}clients">客户端连接</a>
            <a href="${docsBase}credits">关于与致谢</a>
            <a href="${GITHUB_REPO}" target="_blank" rel="noopener">GitHub</a>
          </nav>
        </div>
      </footer>`;
	}
}

if (typeof window !== 'undefined') {
	syncDeviceTheme();
	if (!customElements.get('site-navbar')) customElements.define('site-navbar', SiteNavbar);
	if (!customElements.get('site-footer')) customElements.define('site-footer', SiteFooter);
}
