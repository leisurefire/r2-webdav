import { loginText } from '../i18n/login';
import { locale, t } from '../i18n';
import {
	actionCardMarkup,
	brandMarkup,
	buttonMarkup,
	controlButtonMarkup,
	formFieldMarkup,
	html,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
} from '../ui/markup';

/** Entry-page composition; session behavior belongs to the login controller. */
export function loginViewMarkup(): string {
	const modules = [
		{ icon: 'folder', label: t('files'), detail: loginText('files') },
		{ icon: 'calendar-days', label: t('calendar'), detail: loginText('calendar') },
		{ icon: 'sticky-note', label: t('notes'), detail: loginText('notes') },
		{ icon: 'bookmark', label: t('links'), detail: loginText('bookmarks') },
	];
	return `<main class="login-page">
		${controlButtonMarkup({ content: `${iconMarkup('languages')}<span lang="${locale === 'zh' ? 'en' : 'zh-CN'}">${html(t('language'))}</span>`, className: 'login-language language-button', attributes: { id: 'language-toggle' } })}
		<section class="login-intro" aria-labelledby="intro-title">
			${brandMarkup({ className: 'intro-brand', compact: true })}
			<div class="intro-copy"><h2 id="intro-title">${html(t('hero'))}</h2>
				<ul class="login-modules">${modules.map((module) => `<li><span>${iconMarkup(module.icon)}</span><div><strong>${html(module.label)}</strong><p>${html(module.detail)}</p></div></li>`).join('')}</ul>
				<p class="login-sync">${iconMarkup('refresh-cw')}${html(t('heroCopy'))}</p>
			</div>
		</section>
		<section class="login-panel" aria-labelledby="login-title"><div class="login-box">
			${brandMarkup({ className: 'login-brand', compact: true })}
			<div class="login-heading"><h1 id="login-title">${html(t('welcome'))}</h1><p>${html(t('signIn'))}</p></div>
			<form class="login-form" id="login-form">
				${formFieldMarkup({ label: t('username'), controlId: 'username', control: inputMarkup({ className: 'input', attributes: { id: 'username', name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true } }) })}
				${formFieldMarkup({ label: t('password'), controlId: 'password', control: `<div class="login-password">${inputMarkup({ type: 'password', className: 'input', attributes: { id: 'password', name: 'password', autocomplete: 'current-password', autocapitalize: 'none', spellcheck: 'false', required: true } })}${iconButtonMarkup({ icon: 'eye', label: loginText('showPassword'), className: 'row-action password-toggle', attributes: { id: 'password-toggle', 'aria-controls': 'password' } })}</div>` })}
				${buttonMarkup({ label: t('continue'), icon: 'chevron-right', iconPosition: 'end', tone: 'primary', type: 'submit', attributes: { id: 'login-submit' } })}
			</form>
			<div id="login-error" tabindex="-1"></div>
			<div class="login-divider"><span>${loginText('or')}</span></div>
			${actionCardMarkup({ title: loginText('testAccount'), description: loginText('localOnly'), icon: 'laptop', className: 'test-account-card', attributes: { id: 'test-account-enter' } })}
		</div></section>
	</main>`;
}
