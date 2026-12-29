import { settingsText } from '../i18n/settings';
import npmNoticesUrl from '../../../../third-party/npm-licenses.txt?url';
import nativeNoticesUrl from '../../../../third-party/native-licenses.txt?url';
import referenceNoticesUrl from '../../../../third-party/references-licenses.txt?url';
import { locale } from '../i18n';
import { html, iconMarkup } from '../ui/markup';
import '../styles/credits.css';

const credits = [
	['Lobe Icons', 'https://github.com/lobehub/lobe-icons', 'MIT', 'AI 服务商图标', 'AI provider icons'],
	[
		'Lucide / Feather',
		'https://github.com/lucide-icons/lucide',
		'ISC / MIT',
		'界面及提示框图标',
		'Interface and callout icons',
	],
	[
		'CodeMirror / Lezer',
		'https://github.com/codemirror/dev',
		'MIT',
		'便签编辑与语法解析',
		'Note editing and syntax parsing',
	],
	['Marked', 'https://github.com/markedjs/marked', 'MIT', 'Markdown 渲染', 'Markdown rendering'],
	['DOMPurify', 'https://github.com/cure53/DOMPurify', 'MPL-2.0 OR Apache-2.0', 'HTML 安全净化', 'HTML sanitization'],
	['KaTeX', 'https://github.com/KaTeX/KaTeX', 'MIT', '数学公式与字体', 'Math rendering and fonts'],
	[
		'lunar-typescript',
		'https://github.com/6tail/lunar-typescript',
		'MIT',
		'农历与节气',
		'Lunar calendar and solar terms',
	],
	['ical.js', 'https://github.com/kewisch/ical.js', 'MPL-2.0', 'iCalendar 数据处理', 'iCalendar processing'],
	['xmldom', 'https://github.com/xmldom/xmldom', 'MIT', 'DAV XML 解析', 'DAV XML parsing'],
	[
		'MCP TypeScript SDK / Zod',
		'https://github.com/modelcontextprotocol/typescript-sdk',
		'MIT',
		'MCP 工具与数据校验',
		'MCP tools and validation',
	],
	[
		'Tauri / window-vibrancy',
		'https://github.com/tauri-apps/tauri',
		'MIT OR Apache-2.0',
		'Windows 桌面宿主与窗口材质',
		'Windows desktop host and window effects',
	],
	['VitePress / Vue', 'https://github.com/vuejs/vitepress', 'MIT', '产品文档', 'Product documentation'],
	['Inter', 'https://github.com/rsms/inter', 'OFL-1.1', '文档字体', 'Documentation font'],
] as const;

export function aboutMarkup(): string {
	const arrow = iconMarkup('chevron-right', 'about-chevron');
	const projects = credits
		.map(
			([name, url, license, zh, en]) =>
				`<a class="about-project" href="${url}" target="_blank" rel="noopener noreferrer"><span class="about-project-name">${html(name)}${iconMarkup('chevron-right')}</span><small>${html({ zh, en }[locale])}</small><span class="about-project-license">${html(license)}</span></a>`,
		)
		.join('');
	const licenses = [
		['references', settingsText('references')],
		['npm', settingsText('javascript')],
		['native', settingsText('windows')],
	]
		.map(
			([id, title]) =>
				`<details class="about-disclosure settings-license" data-license="${id}"><summary>${iconMarkup('file-text')}<span class="about-row-copy"><strong>${title}</strong></span>${arrow}</summary><pre tabindex="0" aria-label="${title}"></pre></details>`,
		)
		.join('');
	return `<div class="settings-about">
		<header class="settings-modal-head"><h2 id="settings-modal-title-about">${settingsText('credits')}</h2></header>
		<div class="about-identity"><img src="/truespace.svg" width="44" height="44" alt=""><div><strong>TrueSpace</strong><p>${settingsText('summary')}</p></div></div>
		<nav class="about-links" aria-label="${settingsText('links')}"><a href="https://github.com/leisurefire/r2-webdav" target="_blank" rel="noopener noreferrer">${iconMarkup('code')}${settingsText('repository')}</a><a href="/about/docs/" target="_blank" rel="noopener noreferrer">${iconMarkup('file-text')}${settingsText('docs')}</a></nav>
		<div class="about-section"><h3>${settingsText('acknowledgements')}</h3><p class="about-description">${settingsText('thanks')}</p>
			<div class="about-group">
				<details class="about-disclosure"><summary>${iconMarkup('layout-grid')}<span class="about-row-copy"><strong>${settingsText('assets')}</strong><small>${settingsText('assetsHint')}</small></span><span class="about-count">${credits.length}</span>${arrow}</summary><div class="about-projects">${projects}</div></details>
				<details class="about-disclosure"><summary>${iconMarkup('rotate-ccw')}<span class="about-row-copy"><strong>${settingsText('history')}</strong><small>abersheeran/r2-webdav</small></span>${arrow}</summary><p class="about-history">${settingsText('historyHint')} <a href="https://github.com/abersheeran/r2-webdav" target="_blank" rel="noopener noreferrer">abersheeran/r2-webdav</a>${settingsText('upstream')}</p></details>
			</div>
		</div>
		<div class="about-section"><h3>${settingsText('licenses')}</h3><p class="about-description">${settingsText('expand')}</p><div class="about-group">${licenses}</div></div>
		<p class="about-footnote">${settingsText('licensesHint')}</p>
	</div>`;
}

/** Load the bundled text only when expanded; closing settings cancels pending reads. */
export function installLicenseReaders(panel: HTMLElement): () => void {
	const controller = new AbortController();
	const urls: Record<string, string> = {
		references: referenceNoticesUrl,
		npm: npmNoticesUrl,
		native: nativeNoticesUrl,
	};
	for (const details of panel.querySelectorAll<HTMLDetailsElement>('[data-license]')) {
		let loaded = false;
		let loading = false;
		details.addEventListener(
			'toggle',
			async () => {
				if (!details.open || loaded || loading) return;
				loading = true;
				const pre = details.querySelector('pre')!;
				pre.textContent = settingsText('loading');
				try {
					const response = await fetch(urls[details.dataset.license!], { signal: controller.signal });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const text = await response.text();
					if (controller.signal.aborted) return;
					pre.textContent = text;
					loaded = true;
				} catch {
					if (!controller.signal.aborted) pre.textContent = settingsText('failed');
				} finally {
					loading = false;
				}
			},
			{ signal: controller.signal },
		);
	}
	return () => controller.abort();
}
