/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, hasSession } from '../api/client';
import { renderLogin } from './login';
import { resumeAccountLocalDataWrites } from '../utils/storage';

const view = vi.hoisted(() => ({ render: vi.fn(async () => {}) }));
vi.mock('../shell', () => ({
	get app() {
		return document.querySelector('#app');
	},
	refreshIcons: vi.fn(),
	render: view.render,
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

beforeEach(() => {
	document.body.innerHTML = '<div id="app"></div>';
	history.replaceState({}, '', '/login');
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	resumeAccountLocalDataWrites();
	view.render.mockClear();
	vi.stubGlobal(
		'fetch',
		vi.fn(() => Promise.reject(new Error('Unexpected network request'))),
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!;

it('enters the local workspace in one click with empty required fields and no network', async () => {
	renderLogin();
	button('#test-account-enter').click();
	await vi.waitFor(() => expect(view.render).toHaveBeenCalledOnce());
	expect(location.pathname).toBe('/files');
	expect(hasSession()).toBe(true);
	expect(document.querySelector<HTMLInputElement>('#username')!.value).toBe('');
	expect(fetch).not.toHaveBeenCalled();
});

it('keeps the password selection while toggling visibility and preserves masked fields when switching language', () => {
	renderLogin();
	const password = document.querySelector<HTMLInputElement>('#password')!;
	document.querySelector<HTMLInputElement>('#username')!.value = 'draft';
	password.value = 'sample testing value';
	password.focus();
	password.setSelectionRange(2, 6);
	const toggle = button('#password-toggle');
	const initialLabel = toggle.getAttribute('aria-label');
	toggle.click();
	expect(password.type).toBe('text');
	expect([password.selectionStart, password.selectionEnd]).toEqual([2, 6]);
	expect(toggle.getAttribute('aria-label')).not.toBe(initialLabel);
	expect(toggle.querySelector('[data-lucide="eye-off"]')).toBeTruthy();
	button('#language-toggle').click();
	const next = document.querySelector<HTMLInputElement>('#password')!;
	expect(next.type).toBe('password');
	expect(next.value).toBe(password.value);
	expect(document.querySelector<HTMLInputElement>('#username')!.value).toBe('draft');
	expect(document.activeElement?.id).toBe('language-toggle');
	expect(document.body.innerHTML).not.toContain(password.value);
	expect(localStorage.getItem('password')).toBeNull();
	expect(fetch).not.toHaveBeenCalled();
	button('#language-toggle').click();
});

it('guards both login paths while pending and restores controls after an escaped, focused error', async () => {
	let reject!: (error: Error) => void;
	const login = vi.spyOn(api, 'login').mockImplementation(
		() =>
			new Promise((_, fail) => {
				reject = fail;
			}),
	);
	renderLogin();
	const label = button('#test-account-enter').textContent;
	button('#test-account-enter').click();
	button('#test-account-enter').dispatchEvent(new MouseEvent('click'));
	document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
	expect(login).toHaveBeenCalledOnce();
	expect(button('#login-submit').disabled).toBe(true);
	expect(button('#language-toggle').disabled).toBe(true);
	reject(new Error('<img src=x onerror=alert(1)>'));
	await vi.waitFor(() => expect(button('#test-account-enter').disabled).toBe(false));
	expect(button('#test-account-enter').textContent).toBe(label);
	expect(document.querySelector('#login-error img')).toBeNull();
	expect(document.activeElement?.id).toBe('login-error');
	expect(location.pathname).toBe('/login');
	expect(view.render).not.toHaveBeenCalled();
});

it('retains normal credential submission and does not redirect a disconnected login view', async () => {
	let complete!: () => void;
	const login = vi.spyOn(api, 'login').mockImplementation(
		() =>
			new Promise((resolve) => {
				complete = resolve;
			}),
	);
	renderLogin();
	document.querySelector<HTMLInputElement>('#username')!.value = 'owner';
	document.querySelector<HTMLInputElement>('#password')!.value = 'secret';
	document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
	expect(login).toHaveBeenCalledWith('owner', 'secret');
	expect(button('#login-submit').querySelector('svg.control-spinner')).not.toBeNull();
	expect(button('#login-submit').querySelector('[data-lucide="chevron-right"]')).toBeNull();
	const submit = button('#login-submit');
	const form = document.querySelector('form')!;
	document.querySelector('#app')!.replaceChildren();
	complete();
	await vi.waitFor(() => expect(form.hasAttribute('aria-busy')).toBe(false));
	expect(submit.querySelector('.control-spinner')).toBeNull();
	expect(submit.querySelector('[data-lucide="chevron-right"]')).not.toBeNull();
	expect(view.render).not.toHaveBeenCalled();
	expect(location.pathname).toBe('/login');
});
