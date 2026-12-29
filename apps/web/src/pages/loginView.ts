import { loginText } from '../i18n/login';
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
		${controlButtonMarkup({ content: `${iconMarkup('languages')}<span lang="${locale === 'zh' ? 'en' : 'zh-CN'}">${html(t('language'))}</span>`, className: 'login-language language-button', attributes: { id: 'language-toggle' } })}
		<section class="login-intro" aria-hidden="true">
			${brandMarkup({ className: 'intro-brand' })}
			<div class="intro-copy"><span class="intro-index">${loginText('eyebrow')}</span><h1>${html(t('hero'))}</h1><p>${html(t('heroCopy'))}</p>
			<div class="login-modules">${modules.map((module) => `<span>${iconMarkup(module.icon)}${html(module.label)}</span>`).join('')}</div></div>
			<div class="login-intro-footer"><span>TrueSpace</span><span>${loginText('footer')}</span></div>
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
			<div class="login-divider"><span>${loginText('or')}</span></div>
			${actionCardMarkup({ title: loginText('testAccount'), description: loginText('localOnly'), icon: 'laptop', className: 'test-account-card', attributes: { id: 'test-account-enter' } })}
			<p class="login-footnote">${loginText('testHint')}</p>
		</div></section>
	</main>`;
}
