// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPopupPresenter } from './desktopPopupWindow';
import type { DesktopPopupRequest, DesktopPopupResult } from './desktopPopupTypes';

const request = (requestId: string): DesktopPopupRequest => ({
	requestId,
	kind: 'confirm',
	tone: 'danger',
	theme: 'dark',
	locale: 'zh',
	title: 'Delete?',
	message: 'This cannot be undone.',
	confirmLabel: 'Delete',
	cancelLabel: 'Cancel',
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
}

let dispose = () => {};

function fixture() {
	const host = document.createElement('div');
	document.body.append(host);
	const bridge = { ready: vi.fn().mockResolvedValue(undefined), resolve: vi.fn().mockResolvedValue(undefined) };
	const mounts = new Map<string, { focus: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }>();
	const callbacks = new Map<string, (result: DesktopPopupResult) => void>();
	const mount = vi.fn((payload: DesktopPopupRequest, finish: (result: DesktopPopupResult) => void) => {
		host.textContent = payload.requestId;
		const handle = { focus: vi.fn(), dispose: vi.fn() };
		mounts.set(payload.requestId, handle);
		callbacks.set(payload.requestId, finish);
		return handle;
	});
	const presenter = createPopupPresenter(host, bridge, mount);
	dispose = presenter.dispose;
	return { host, bridge, mounts, callbacks, mount, presenter };
}

beforeEach(() => {
	vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
		queueMicrotask(() => callback(0));
		return 1;
	});
});

afterEach(() => {
	dispose();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('does not reveal a menu dismissed before its initial measurement frame', async () => {
	const { presenter, bridge, mounts, host } = fixture();
	const opening = presenter.present(request('first'));
	presenter.clear('first');
	await opening;
	expect(bridge.ready).not.toHaveBeenCalled();
	expect(mounts.get('first')?.focus).not.toHaveBeenCalled();
	expect(mounts.get('first')?.dispose).toHaveBeenCalledOnce();
	expect(host.childNodes).toHaveLength(0);
});

it('keeps fractional content height when scrollHeight rounds a short dialog down', async () => {
	const { presenter, bridge, host } = fixture();
	Object.defineProperty(host, 'scrollHeight', { value: 190 });
	vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ height: 190.4 } as DOMRect);
	await presenter.present(request('fractional-height'));
	expect(bridge.ready).toHaveBeenCalledExactlyOnceWith('fractional-height', 412, 191);
});

it('ignores late ready and closed responses belonging to a replaced popup', async () => {
	const { presenter, bridge, mounts, host } = fixture();
	const lateReady = deferred();
	bridge.ready.mockReturnValueOnce(lateReady.promise);
	const first = presenter.present(request('first'));
	await vi.waitFor(() => expect(bridge.ready).toHaveBeenCalledOnce());
	await presenter.present(request('second'));
	presenter.clear('first');
	lateReady.resolve();
	await first;
	expect(host.textContent).toBe('second');
	expect(mounts.get('first')?.focus).not.toHaveBeenCalled();
	expect(mounts.get('second')?.focus).toHaveBeenCalledOnce();
});

it('does not resurrect an init snapshot delivered after that request closed', async () => {
	const { presenter, mount, bridge } = fixture();
	presenter.clear('cancelled-before-init');
	await presenter.present(request('cancelled-before-init'));
	expect(mount).not.toHaveBeenCalled();
	expect(bridge.ready).not.toHaveBeenCalled();
});

it('settles rapid double submission only once and clears the entered content', async () => {
	const { presenter, callbacks, bridge, host } = fixture();
	await presenter.present(request('first'));
	callbacks.get('first')!(true);
	callbacks.get('first')!(true);
	await vi.waitFor(() => expect(host.childNodes).toHaveLength(0));
	expect(bridge.resolve).toHaveBeenCalledExactlyOnceWith('first', true);
});

it('cancels a rejected submission before clearing an owned modal', async () => {
	const { presenter, callbacks, bridge, host } = fixture();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	bridge.resolve.mockRejectedValueOnce(new Error('invalid result'));
	await presenter.present(request('first'));
	callbacks.get('first')!(true);
	await vi.waitFor(() => expect(host.childNodes).toHaveLength(0));
	expect(bridge.resolve.mock.calls).toEqual([
		['first', true],
		['first', null],
	]);
});

it('retains a retryable Escape path if both response and cancellation fail', async () => {
	const { presenter, callbacks, bridge, host } = fixture();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	bridge.resolve.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
	await presenter.present(request('first'));
	callbacks.get('first')!(true);
	await vi.waitFor(() => expect(bridge.resolve).toHaveBeenCalledTimes(2));
	expect(host.textContent).toBe('first');
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
	await vi.waitFor(() => expect(host.childNodes).toHaveLength(0));
});

it('cycles the owned dialog keyboard focus without leaving its controls', async () => {
	const { presenter, host } = fixture();
	await presenter.present(request('first'));
	host.innerHTML = '<input><button>Cancel</button><button>Save</button>';
	const controls = [...host.querySelectorAll<HTMLElement>('input, button')];
	controls.at(-1)!.focus();
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
	expect(document.activeElement).toBe(controls[0]);
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
	expect(document.activeElement).toBe(controls.at(-1));
});

it('ignores composing Escape and dismisses on a subsequent ordinary Escape', async () => {
	const { presenter, bridge } = fixture();
	await presenter.present(request('first'));
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
	expect(bridge.resolve).not.toHaveBeenCalled();
	document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
	expect(bridge.resolve).toHaveBeenCalledExactlyOnceWith('first', null);
});

it('releases a failed renderer without exposing a partially rendered window', async () => {
	const { presenter, mount, bridge, host } = fixture();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	mount.mockImplementationOnce(() => {
		host.textContent = 'partial';
		throw new Error('invalid presentation');
	});
	await presenter.present(request('broken'));
	expect(bridge.ready).not.toHaveBeenCalled();
	expect(bridge.resolve).toHaveBeenCalledExactlyOnceWith('broken', null);
	expect(host.childNodes).toHaveLength(0);
	expect(document.documentElement.classList.contains('popup-measuring')).toBe(false);
});
