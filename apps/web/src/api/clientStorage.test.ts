/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import {
	AI_MODEL_FALLBACK,
	aiChatMode,
	aiModelForAction,
	api,
	availableAiModels,
	hasSession,
	listenForSessionEnd,
	listenForSessionLifecycle,
	saveAiChatMode,
	saveAiModelForAction,
	saveAvailableAiModels,
} from './client';

afterEach(async () => {
	if (hasSession()) await api.logout().catch(() => {});
	vi.unstubAllGlobals();
});

it('keeps a transient authenticated session and settings when storage is denied', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		removeItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
	});
	const token = '00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
	const requests: Request[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			const pathname = new URL(String(input)).pathname;
			if (pathname.endsWith('/auth/login'))
				return Response.json({ ok: true, data: { token, expiresAt: '2099-01-01T00:00:00.000Z' } });
			if (pathname.endsWith('/auth/devices')) return Response.json({ ok: true, data: [] });
			return Response.json({ ok: true, data: { loggedOut: true } });
		}),
	);

	expect(availableAiModels()).toEqual(AI_MODEL_FALLBACK);
	expect(aiModelForAction('chat')).toBe(AI_MODEL_FALLBACK[0]);
	expect(aiChatMode()).toBe('edit');
	expect(() => saveAvailableAiModels(['custom/model'])).not.toThrow();
	expect(() => saveAiModelForAction('chat', 'custom/model')).not.toThrow();
	expect(() => saveAiChatMode('ask')).not.toThrow();

	await api.login('person', 'secret');
	expect(hasSession()).toBe(true);
	await api.devices();
	expect(requests.at(-1)?.headers.get('Authorization')).toBe(`Bearer ${token}`);
	await api.logout();
	expect(hasSession()).toBe(false);
});

it('notifies this tab when the session ends in another tab', () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	vi.stubGlobal('localStorage', {
		getItem: () => null,
		setItem: () => {},
		removeItem: () => {},
	});
	const listener = vi.fn();
	const stop = listenForSessionEnd(listener);
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: 'previous-token' },
		newValue: { value: null },
	});
	window.dispatchEvent(event);

	expect(listener).toHaveBeenCalledOnce();
	stop();
});

it('reports a new cross-tab session when a credential is stored', () => {
	vi.stubGlobal('BroadcastChannel', undefined);
	const started = vi.fn();
	const stop = listenForSessionLifecycle({ started });
	const event = new Event('storage');
	Object.defineProperties(event, {
		key: { value: 'r2_session_token' },
		oldValue: { value: null },
		newValue: { value: 'new-token' },
	});
	window.dispatchEvent(event);

	expect(started).toHaveBeenCalledOnce();
	stop();
});
