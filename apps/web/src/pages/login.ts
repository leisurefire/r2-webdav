import '../styles/login.css';
import { api } from '../api/client';
import { app, errorMessage, refreshIcons, render } from '../shell';
import { locale, setLocale, t } from '../i18n';
import { withControlsBusy } from '../ui/controls';
import { loginText } from '../i18n/login';
import { paintIcons } from '../ui/icons';
import { iconMarkup, errorBannerMarkup } from '../ui/markup';
import { TEST_ACCOUNT_PASSWORD, TEST_ACCOUNT_USERNAME } from '../api/localTestAccount';
import { trySetLocalStorage } from '../utils/storage';
import { loginViewMarkup } from './loginView';

export function renderLogin(): void {
	document.title = `${t('continue')} · TrueSpace`;
	app.innerHTML = loginViewMarkup();
	refreshIcons();
	const language = app.querySelector<HTMLButtonElement>('#language-toggle')!;
	language.addEventListener('click', () => {
		setLocale(locale === 'en' ? 'zh' : 'en');
		trySetLocalStorage('r2_locale', locale);
		renderLogin();
		// Copy values directly between input elements, never into markup or storage.
		app.querySelector<HTMLInputElement>('#username')!.value = username.value;
		app.querySelector<HTMLInputElement>('#password')!.value = password.value;
		app.querySelector<HTMLButtonElement>('#language-toggle')!.focus({ preventScroll: true });
	});
	const form = app.querySelector<HTMLFormElement>('#login-form')!;
	const submit = app.querySelector<HTMLButtonElement>('#login-submit')!;
	const testAccount = app.querySelector<HTMLButtonElement>('#test-account-enter')!;
	const error = app.querySelector<HTMLDivElement>('#login-error')!;
	const username = app.querySelector<HTMLInputElement>('#username')!;
	const password = app.querySelector<HTMLInputElement>('#password')!;
	const toggle = app.querySelector<HTMLButtonElement>('#password-toggle')!;
	function reveal(visible: boolean): void {
		const selection = [password.selectionStart, password.selectionEnd] as const;
		password.type = visible ? 'text' : 'password';
		if (selection[0] != null && selection[1] != null) password.setSelectionRange(...selection);
		toggle.title = loginText(visible ? 'hidePassword' : 'showPassword');
		toggle.setAttribute('aria-label', toggle.title);
		toggle.innerHTML = iconMarkup(visible ? 'eye-off' : 'eye');
		paintIcons(toggle);
	}
	let pending = false;
	toggle.addEventListener('mousedown', (event) => {
		if (document.activeElement === password) event.preventDefault();
	});
	toggle.addEventListener('click', () => {
		if (!pending) reveal(password.type === 'password');
	});

	async function signIn(user: string, secret: string, trigger: HTMLButtonElement): Promise<void> {
		if (pending) return;
		pending = true;
		if (password.type === 'text') reveal(false);
		toggle.disabled = true;
		error.replaceChildren();
		form.setAttribute('aria-busy', 'true');
		const copy = trigger === submit ? submit.querySelector('span') : testAccount.querySelector('strong');
		const previousLabel = copy?.textContent ?? '';
		if (copy) copy.textContent = t('signingIn');
		try {
			await withControlsBusy([submit, testAccount, language], async () => {
				await api.login(user, secret);
				// Navigation may have already replaced the login view.
				if (!form.isConnected) return;
				history.replaceState({}, '', '/files');
				await render();
			});
		} catch (reason) {
			if (form.isConnected) {
				error.innerHTML = errorBannerMarkup(errorMessage(reason, trigger === testAccount ? 'testLogin' : 'login'));
				error.focus();
			}
		} finally {
			pending = false;
			toggle.disabled = false;
			form.removeAttribute('aria-busy');
			if (copy) copy.textContent = previousLabel;
		}
	}

	testAccount.addEventListener('click', () => void signIn(TEST_ACCOUNT_USERNAME, TEST_ACCOUNT_PASSWORD, testAccount));
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		void signIn(username.value, password.value, submit);
	});
}
