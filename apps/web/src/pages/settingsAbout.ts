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

const label = (zh: string, en: string) => (locale === 'zh' ? zh : en);

export function aboutMarkup(): string {
	const arrow = iconMarkup('chevron-right', 'about-chevron');
	const projects = credits
		.map(
			([name, url, license, zh, en]) =>
				`<a class="about-project" href="${url}" target="_blank" rel="noopener noreferrer"><span class="about-project-name">${html(name)}${iconMarkup('chevron-right')}</span><small>${html(label(zh, en))}</small><span class="about-project-license">${html(license)}</span></a>`,
		)
		.join('');
	const licenses = [
		['references', label('参考项目、图标与字体', 'References, icons and fonts')],
		['npm', label('JavaScript 依赖', 'JavaScript dependencies')],
		['native', label('Windows 原生依赖', 'Windows native dependencies')],
	]
		.map(
			([id, title]) =>
				`<details class="about-disclosure settings-license" data-license="${id}"><summary>${iconMarkup('file-text')}<span class="about-row-copy"><strong>${title}</strong></span>${arrow}</summary><pre tabindex="0" aria-label="${title}"></pre></details>`,
		)
		.join('');
	return `<div class="settings-about">
		<header class="settings-modal-head"><h2 id="settings-modal-title-about">${label('关于与致谢', 'About & acknowledgements')}</h2></header>
		<div class="about-identity"><img src="/favicon.png" width="44" height="44" alt=""><div><strong>TrueSpace</strong><p>${label('文件、便签与日历，自在一处。', 'A space for your files, notes and calendars.')}</p></div></div>
		<nav class="about-links" aria-label="${label('TrueSpace 相关链接', 'TrueSpace links')}"><a href="https://github.com/leisurefire/r2-webdav" target="_blank" rel="noopener noreferrer">${iconMarkup('code')}${label('项目仓库', 'Source repository')}</a><a href="/about/docs/" target="_blank" rel="noopener noreferrer">${iconMarkup('file-text')}${label('使用文档', 'Documentation')}</a></nav>
		<div class="about-section"><h3>${label('开源致谢', 'Acknowledgements')}</h3><p class="about-description">${label('感谢开源社区提供的代码、图标和基础能力。', 'Built with code, icons and tools from the open-source community.')}</p>
			<div class="about-group">
				<details class="about-disclosure"><summary>${iconMarkup('layout-grid')}<span class="about-row-copy"><strong>${label('依赖与素材', 'Projects & assets')}</strong><small>${label('编辑器、日历、图标与桌面框架', 'Editing, calendars, icons and desktop tools')}</small></span><span class="about-count">${credits.length}</span>${arrow}</summary><div class="about-projects">${projects}</div></details>
				<details class="about-disclosure"><summary>${iconMarkup('rotate-ccw')}<span class="about-row-copy"><strong>${label('历史参考', 'Historical reference')}</strong><small>abersheeran/r2-webdav</small></span>${arrow}</summary><p class="about-history">${label('早期 WebDAV 实现参考并沿用了', 'The early WebDAV implementation referenced and reused portions of')} <a href="https://github.com/abersheeran/r2-webdav" target="_blank" rel="noopener noreferrer">abersheeran/r2-webdav</a>${label(' 的部分代码（上游目前采用 Apache-2.0）。TrueSpace 的架构和功能此后已大幅演进；此处仅标注相应代码的历史来源。', ' (upstream currently uses Apache-2.0). TrueSpace has since substantially evolved in architecture and functionality; this credit identifies the history of those portions.')}</p></details>
			</div>
		</div>
		<div class="about-section"><h3>${label('开源许可', 'Open-source licenses')}</h3><p class="about-description">${label('版权声明与许可全文，随应用提供，可离线阅读。', 'Copyright notices and full license texts, included for offline reading.')}</p><div class="about-group">${licenses}</div></div>
		<p class="about-footnote">${label('许可适用于各自的第三方内容。品牌名称与标识归相应权利人所有。', 'Licenses apply to their respective third-party material. Brands and logos belong to their owners.')}</p>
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
				pre.textContent = label('正在读取…', 'Loading…');
				try {
					const response = await fetch(urls[details.dataset.license!], { signal: controller.signal });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const text = await response.text();
					if (controller.signal.aborted) return;
					pre.textContent = text;
					loaded = true;
				} catch {
					if (!controller.signal.aborted)
						pre.textContent = label(
							'读取失败，请收起后重新展开重试。',
							'Could not load. Close and expand this section to retry.',
						);
				} finally {
					loading = false;
				}
			},
			{ signal: controller.signal },
		);
	}
	return () => controller.abort();
}
