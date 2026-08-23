import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, hasSession } from './client';
import { BACKEND_SESSION_TOKEN_KEY, TEST_DATA_KEY } from './localTestAccount';

const values = new Map<string, string>();

beforeEach(() => {
	values.clear();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	vi.stubGlobal(
		'fetch',
		vi.fn(() => Promise.reject(new Error('network access is forbidden in this test'))),
	);
});

describe('local test account', () => {
	it('logs in and serves mutable workspace data without contacting the backend', async () => {
		await api.login('test', 'test');
		expect(hasSession()).toBe(true);
		expect(localStorage.getItem(BACKEND_SESSION_TOKEN_KEY)).toBeNull();
		expect(fetch).not.toHaveBeenCalled();

		const initial = await api.listFiles('');
		expect(initial.entries.map((entry) => entry.name)).toContain('Welcome.txt');
		await api.saveTextFile('local.txt', 'browser only', 'text/plain');
		expect(await api.previewFile('local.txt')).toEqual(new Blob(['browser only'], { type: 'text/plain' }));
		expect((await api.listFiles('')).entries.map((entry) => entry.name)).toContain('local.txt');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('removes a stale bearer token and cannot reuse it while the test session is active', async () => {
		await api.login('test', 'test');
		localStorage.setItem(
			BACKEND_SESSION_TOKEN_KEY,
			'00000000-0000-4000-8000-000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
		);

		expect(hasSession()).toBe(true);
		expect(localStorage.getItem(BACKEND_SESSION_TOKEN_KEY)).toBeNull();
		await api.listFiles('');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('rejects AI and invalid test credentials locally without any network request', async () => {
		await expect(api.login('test', 'wrong')).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
		expect(fetch).not.toHaveBeenCalled();

		await api.login('test', 'test');
		await expect(api.ai({ model: 'anything', action: 'generate', text: 'hello' }, () => {})).rejects.toMatchObject({
			status: 403,
			code: 'FORBIDDEN',
		});
		await expect(api.aiModels()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('clears the local session without calling logout on the server', async () => {
		await api.login('test', 'test');
		expect(localStorage.getItem(TEST_DATA_KEY)).not.toBeNull();
		await api.logout();
		expect(hasSession()).toBe(false);
		expect(localStorage.getItem(TEST_DATA_KEY)).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});
});
