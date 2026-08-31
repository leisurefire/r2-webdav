import { api } from '../api/client';
import { app, errorMessage, refreshIcons, render } from '../shell';
import { locale, setLocale, t } from '../i18n';
import { withControlsBusy } from '../ui/controls';
import {
	buttonMarkup,
	controlButtonMarkup,
	errorBannerMarkup,
	formFieldMarkup,
	iconMarkup,
	inputMarkup,
} from '../ui/markup';
import { TEST_ACCOUNT_PASSWORD, TEST_ACCOUNT_USERNAME } from '../api/localTestAccount';
import { trySetLocalStorage } from '../utils/storage';

export function renderLogin(): void {
	document.title = `${t('continue')} · TrueSpace`;
	app.innerHTML = `<main class="login-page">
		${controlButtonMarkup({ content: `${iconMarkup('languages')}<span>${t('language')}</span>`, className: 'login-language language-button', attributes: { id: 'language-toggle' } })}
		<section class="login-intro" aria-hidden="true"><div class="intro-brand"><img class="brand-logo" src="/favicon.png" alt=""><span>TrueSpace</span></div><div class="intro-copy"><span class="intro-index">01 / 04</span><h1>${t('hero')}</h1><p>${t('heroCopy')}</p></div><div class="storage-signal"><span>True</span><i data-lucide="cloud"></i></div></section>
		<section class="login-panel"><div class="login-box"><div class="login-brand"><img class="brand-logo" src="/favicon.png" alt=""><span>TrueSpace</span></div><div class="login-heading"><span class="page-kicker">${t('secureAccess')}</span><h1>${t('welcome')}</h1><p>${t('signIn')}</p></div>
		<form class="login-form" id="login-form">${formFieldMarkup({ label: t('username'), controlId: 'username', control: inputMarkup({ className: 'input', attributes: { id: 'username', autocomplete: 'username', required: true } }) })}${formFieldMarkup({ label: t('password'), controlId: 'password', control: inputMarkup({ type: 'password', className: 'input', attributes: { id: 'password', autocomplete: 'current-password', required: true } }) })}<div id="login-error"></div>${buttonMarkup({ label: t('continue'), tone: 'primary', type: 'submit', attributes: { id: 'login-submit' } })}</form>${controlButtonMarkup({ content: `<span><strong>${locale === 'zh' ? '本地测试账户' : 'Local test account'}</strong><small>${locale === 'zh' ? '不访问 AI 或后端服务器，数据仅保存在此浏览器' : 'No AI or backend access; data stays in this browser'}</small></span><code>${TEST_ACCOUNT_USERNAME} / ${TEST_ACCOUNT_PASSWORD}</code>`, className: 'test-account-card', attributes: { id: 'test-account-fill' } })}<p class="login-footnote">${locale === 'zh' ? '仅限授权用户访问。' : 'Authorized access only.'}</p></div></section>
	</main>`;
	refreshIcons();
	document.querySelector('#language-toggle')?.addEventListener('click', () => {
		setLocale(locale === 'en' ? 'zh' : 'en');
		trySetLocalStorage('r2_locale', locale);
		document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
		renderLogin();
	});
	const form = document.querySelector<HTMLFormElement>('#login-form');
	const submit = document.querySelector<HTMLButtonElement>('#login-submit');
	const error = document.querySelector<HTMLDivElement>('#login-error');
	const username = document.querySelector<HTMLInputElement>('#username');
	const password = document.querySelector<HTMLInputElement>('#password');
	if (!form || !submit || !error || !username || !password) return;
	document.querySelector('#test-account-fill')?.addEventListener('click', () => {
		username.value = TEST_ACCOUNT_USERNAME;
		password.value = TEST_ACCOUNT_PASSWORD;
		submit.focus();
	});
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		submit.textContent = t('signingIn');
		error.innerHTML = '';
		try {
			await withControlsBusy([submit], async () => {
				await api.login(username.value, password.value);
				history.replaceState({}, '', '/files');
				await render();
			});
		} catch (reason) {
			error.innerHTML = errorBannerMarkup(errorMessage(reason));
			submit.textContent = t('continue');
		}
	});
}
