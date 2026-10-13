/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLocale } from '../i18n';
import { aboutMarkup, installLicenseReaders } from './settingsAbout';

let dispose: (() => void) | undefined;
const fetchMock = vi.fn();

beforeEach(() => {
	setLocale('zh');
	document.body.innerHTML = aboutMarkup();
	fetchMock.mockReset();
	vi.stubGlobal('fetch', fetchMock);
	dispose = installLicenseReaders(document.body);
});

afterEach(() => {
	dispose?.();
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

function expand() {
	const details = document.querySelector<HTMLDetailsElement>('[data-license="npm"]')!;
	details.open = true;
	details.dispatchEvent(new Event('toggle'));
	return details;
}

it('loads bundled notices on demand and treats license content as plain text', async () => {
	expect(fetchMock).not.toHaveBeenCalled();
	const text = 'Copyright Example\n<script>window.injected = true</script>';
	fetchMock.mockResolvedValue(new Response(text));
	const details = expand();
	await vi.waitFor(() => expect(details.querySelector('pre')?.textContent).toBe(text));
	expect(details.querySelector('script')).toBeNull();
	expect(fetchMock).toHaveBeenCalledTimes(1);
	details.dispatchEvent(new Event('toggle'));
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('allows retry after a failed read and cancels reads when settings closes', async () => {
	fetchMock.mockRejectedValueOnce(new Error('offline'));
	const details = expand();
	await vi.waitFor(() => expect(details.textContent).toContain('读取失败'));
	fetchMock.mockResolvedValueOnce(new Response('MIT License'));
	details.open = false;
	details.dispatchEvent(new Event('toggle'));
	details.open = true;
	details.dispatchEvent(new Event('toggle'));
	await vi.waitFor(() => expect(details.querySelector('pre')?.textContent).toBe('MIT License'));
	const signal = fetchMock.mock.calls[1][1].signal as AbortSignal;
	dispose?.();
	expect(signal.aborted).toBe(true);
});
