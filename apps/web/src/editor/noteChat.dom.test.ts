/** @vitest-environment jsdom */

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, type NoteChatSession } from '../api/client';
import { bindNoteContextChat } from './noteChat';
import { bindMarkdownAiAssistant } from './aiAssistant';

vi.mock('../ui/bottomSheet', () => ({ mountBottomSheet: () => null }));
vi.mock('../ui/dropdown', () => ({
	enhanceSelect: () => ({ refresh: vi.fn(), open: vi.fn(), close: vi.fn(), destroy: vi.fn() }),
}));
vi.mock('./aiUi', () => ({
	paintAiIcons: vi.fn(),
	populateModelSelect: vi.fn(),
	providerLogoElement: vi.fn(),
}));

let view: EditorView;
let root: HTMLElement;
let dispose: () => void;
let onError = vi.fn<(error: unknown) => void>();
const noteId = '2db41b4b-17d3-4aba-ae70-b34ef69ae306';
const chatId = '1db41b4b-17d3-4aba-ae70-b34ef69ae306';
const editAnswer = '[[R2_EDIT]]\n<<<<<<< SEARCH\nbefore\n=======\nafter\n>>>>>>> REPLACE';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function settle() {
	for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

function chat(id = chatId): NoteChatSession {
	return {
		id,
		title: id,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		contextKey: '',
		contextLabel: 'Note',
		messages: [],
	};
}

function panel() {
	return root.querySelector<HTMLElement>('.note-ai-chat-panel:not(.is-closing)')!;
}

function open(prompt = '') {
	root.dispatchEvent(new CustomEvent('r2:open-ai-chat', { detail: { noteId, prompt, mode: 'edit' } }));
}

function submit(question = 'Change before to after') {
	panel().querySelector<HTMLTextAreaElement>('[data-chat-input]')!.value = question;
	panel().querySelector<HTMLButtonElement>('[data-chat-send]')!.click();
}

function openWritingPanel() {
	dispose();
	root.querySelector('[data-note-ai-chat]')!.remove();
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '' } });
	vi.spyOn(view, 'coordsAtPos').mockReturnValue(null);
	const host = root.querySelector<HTMLElement>('[data-editor-host]')!;
	dispose = bindMarkdownAiAssistant(view, host, 'en', { onError }).destroy;
	host.querySelector<HTMLButtonElement>('.ai-empty-prompt')!.click();
	return document.querySelector<HTMLElement>('.ai-panel')!;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
	root = document.body.appendChild(document.createElement('div'));
	root.className = 'note-editor';
	root.innerHTML = '<button data-note-ai-chat></button><div data-note-compose><div data-editor-host></div></div>';
	const host = root.querySelector<HTMLElement>('[data-editor-host]')!;
	view = new EditorView({ state: EditorState.create({ doc: 'before' }), parent: host });
	onError = vi.fn();
	dispose = bindNoteContextChat(view, host, 'en', { noteId, onError });
	vi.spyOn(api, 'noteAiChats').mockResolvedValue([]);
	vi.spyOn(api, 'updateNoteAiChat').mockResolvedValue(chat());
});

afterEach(() => {
	dispose();
	view.destroy();
	document.body.replaceChildren();
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('blocks keyboard submission while chat history is loading', async () => {
	const history = deferred<NoteChatSession[]>();
	vi.mocked(api.noteAiChats).mockReturnValue(history.promise);
	const generate = vi.spyOn(api, 'ai').mockResolvedValue();
	open();
	const input = panel().querySelector<HTMLTextAreaElement>('[data-chat-input]')!;
	input.value = 'Question';
	input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	expect(generate).not.toHaveBeenCalled();
	expect(input.value).toBe('Question');
	history.resolve([]);
	await settle();
});

it('ignores a stopped writing stream after a replacement request starts', async () => {
	const first = deferred<void>();
	const second = deferred<void>();
	vi.spyOn(api, 'ai')
		.mockImplementationOnce(async (_input, onToken) => {
			await first.promise;
			onToken('old answer');
		})
		.mockImplementationOnce(async (_input, onToken) => {
			await second.promise;
			onToken('new answer');
		});
	const writing = openWritingPanel();
	const input = writing.querySelector<HTMLTextAreaElement>('[data-ai-instruction]')!;
	const send = writing.querySelector<HTMLButtonElement>('[data-ai-form] .ai-send')!;
	const main = writing.querySelector<HTMLButtonElement>('[data-ai-main]')!;
	input.value = 'First request';
	send.click();
	main.click();
	input.value = 'Second request';
	send.click();
	first.resolve();
	await settle();
	expect(main.textContent).toContain('Stop');
	second.resolve();
	await settle();
	main.click();
	expect(view.state.doc.toString()).toBe('new answer');
});

it('does not insert generated writing into a changed note', async () => {
	vi.spyOn(api, 'ai').mockImplementation(async (_input, onToken) => {
		onToken('generated');
	});
	const writing = openWritingPanel();
	writing.querySelector<HTMLTextAreaElement>('[data-ai-instruction]')!.value = 'Write';
	writing.querySelector<HTMLButtonElement>('[data-ai-form] .ai-send')!.click();
	await settle();
	view.dispatch({ changes: { from: 0, insert: 'manual edit' } });
	writing.querySelector<HTMLButtonElement>('[data-ai-main]')!.click();
	expect(view.state.doc.toString()).toBe('manual edit');
	expect(onError).toHaveBeenCalledOnce();
});

it('ignores an old panel history response after close and reopen', async () => {
	const first = deferred<NoteChatSession[]>();
	const second = deferred<NoteChatSession[]>();
	vi.mocked(api.noteAiChats).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
	const generate = vi.spyOn(api, 'ai').mockResolvedValue();
	open('Old automatic request');
	panel().querySelector<HTMLButtonElement>('[data-chat-close]')!.click();
	open();
	first.resolve([chat()]);
	await settle();
	expect(generate).not.toHaveBeenCalled();
	expect(panel().querySelector<HTMLButtonElement>('[data-chat-send]')!.disabled).toBe(true);
	second.resolve([]);
	await settle();
	expect(panel().querySelector<HTMLSelectElement>('[data-chat-history]')!.options).toHaveLength(1);
});

it('does not apply an AI edit when the note changed during generation', async () => {
	const request = deferred<void>();
	vi.spyOn(api, 'ai').mockImplementation(async (_input, onToken) => {
		await request.promise;
		onToken(editAnswer);
	});
	open();
	await settle();
	submit();
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'manual edit' } });
	request.resolve();
	await settle();
	expect(view.state.doc.toString()).toBe('manual edit');
	expect(onError).toHaveBeenCalledOnce();
	expect(panel().querySelector('[data-review-accept]')).toBeNull();
});

it('aborts the old request when switching chats and ignores late tokens', async () => {
	vi.mocked(api.noteAiChats).mockResolvedValue([chat()]);
	const request = deferred<void>();
	let signal: AbortSignal | undefined;
	vi.spyOn(api, 'ai').mockImplementation(async (_input, onToken, requestSignal) => {
		signal = requestSignal;
		await request.promise;
		onToken(editAnswer);
	});
	open();
	await settle();
	submit();
	const history = panel().querySelector<HTMLSelectElement>('[data-chat-history]')!;
	history.value = chatId;
	history.dispatchEvent(new Event('change'));
	expect(signal?.aborted).toBe(true);
	request.resolve();
	await settle();
	expect(view.state.doc.toString()).toBe('before');
	expect(panel().querySelectorAll('.note-ai-chat-message')).toHaveLength(0);
	expect(panel().querySelector<HTMLButtonElement>('[data-chat-send]')!.title).toBe('Submit');
});

it.each(['data-review-accept', 'data-review-diff', 'data-review-below', 'data-review-revert', 'data-chat-close'])(
	'preserves manual edits when using %s during an AI review',
	async (action) => {
		vi.spyOn(api, 'ai').mockImplementation(async (_input, onToken) => {
			onToken(editAnswer);
		});
		open();
		await settle();
		submit();
		await settle();
		expect(panel().querySelector('[data-review-accept]')).not.toBeNull();
		view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'manual edit' } });
		panel().querySelector<HTMLButtonElement>(`[${action}]`)!.click();
		expect(view.state.doc.toString()).toBe('manual edit');
	},
);
