import { locale, t } from '../i18n';
import {
	actionCardMarkup,
	brandMarkup,
	buttonMarkup,
	controlButtonMarkup,
	formFieldMarkup,
	html,
	iconMarkup,
	inputMarkup,
} from '../ui/markup';

/** Entry-page composition; session behavior belongs to the login controller. */
export function loginViewMarkup(): string {
	const modules = [
		{ icon: 'folder', label: t('files') },
		{ icon: 'calendar-days', label: t('calendar') },
		{ icon: 'sticky-note', label: t('notes') },
		{ icon: 'bookmark', label: t('links') },
	];
	return `<main class="login-page">
		${controlButtonMarkup({ content: `${iconMarkup('languages')}<span>${html(t('language'))}</span>`, className: 'login-language language-button', attributes: { id: 'language-toggle' } })}
		<section class="login-intro" aria-hidden="true">
			${brandMarkup({ className: 'intro-brand' })}
			<div class="intro-copy"><span class="intro-index">${locale === 'zh' ? '你的日常，自有空间' : 'A little space for your everyday'}</span><h1>${
				locale === 'zh'
					? t('hero')
							.split('，')
							.map((line) => `<span class="intro-headline-line">${html(line)}</span>`)
							.join('')
					: html(t('hero'))
			}</h1><p>${html(t('heroCopy'))}</p>
			<div class="login-modules">${modules.map((module) => `<span>${iconMarkup(module.icon)}${html(module.label)}</span>`).join('')}</div></div>
			<div class="login-intro-footer"><span>TrueSpace</span><span>${locale === 'zh' ? '简单 · 专注 · 有序' : 'Simple. Focused. Organized.'}</span></div>
		</section>
		<section class="login-panel" aria-labelledby="login-title"><div class="login-box">
			${brandMarkup({ className: 'login-brand' })}
			<div class="login-heading"><span class="page-kicker">${iconMarkup('shield-check')}${html(t('secureAccess'))}</span><h1 id="login-title">${html(t('welcome'))}</h1><p>${html(t('signIn'))}</p></div>
			<form class="login-form" id="login-form">
				${formFieldMarkup({ label: t('username'), controlId: 'username', control: inputMarkup({ className: 'input', attributes: { id: 'username', name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true } }) })}
				${formFieldMarkup({ label: t('password'), controlId: 'password', control: inputMarkup({ type: 'password', className: 'input', attributes: { id: 'password', name: 'password', autocomplete: 'current-password', required: true } }) })}
				${buttonMarkup({ label: t('continue'), icon: 'chevron-right', iconPosition: 'end', tone: 'primary', type: 'submit', attributes: { id: 'login-submit' } })}
			</form>
			<div id="login-error" tabindex="-1"></div>
			<div class="login-divider"><span>${locale === 'zh' ? '先看看这里' : 'Take a look around'}</span></div>
			${actionCardMarkup({ title: locale === 'zh' ? '使用测试账户，立即体验' : 'Explore with a test account', description: locale === 'zh' ? '一键进入 · 数据仅保存在此浏览器' : 'One click to enter · Data stays in this browser', icon: 'laptop', className: 'test-account-card', attributes: { id: 'test-account-enter' } })}
			<p class="login-footnote">${locale === 'zh' ? '测试账户无需密码，不连接后端或 AI 服务。' : 'No password needed for the test account. No backend or AI connections.'}</p>
		</div></section>
	</main>`;
}
