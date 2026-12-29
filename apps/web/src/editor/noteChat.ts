import { errorMessage } from '../i18n/errors';
import { formatNumber } from '../i18n/format';
import { Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { MessageCircle, Pencil, Trash2 } from 'lucide';
import {
	aiChatMode,
	aiModelForAction,
	api,
	ApiError,
	availableAiModels,
	saveAiChatMode,
	saveAiModelForAction,
	type NoteChatChange,
	type NoteChatSession,
} from '../api/client';
import { mountBottomSheet, type BottomSheetHandle } from '../ui/bottomSheet';
import { createModalDialog, openConfirmDialog, openTextInputDialog, showModalDialog } from '../ui/dialogs';
import { enhanceSelect, type CustomSelectHandle } from '../ui/dropdown';
import { createButtonElement } from '../ui/elements';
import { onDisconnect } from '../ui/lifecycle';
import {
	buttonMarkup,
	controlButtonMarkup,
	html,
	iconButtonMarkup,
	iconMarkup,
	optionMarkup,
	selectMarkup,
	spinnerMarkup,
	textareaMarkup,
} from '../ui/markup';
import {
	applyChatEditPatches,
	canSafelyRevert,
	mapChatSegments,
	parseAiCitations,
	parseChatAiEnvelope,
	type AiCitation,
} from './aiParsing';
import { paintAiIcons as paintIcons, populateModelSelect, providerLogoElement } from './aiUi';
import { markNewContent, showEditorHighlight } from './editorHighlights';
import { clearAiReview, showAiReview, type AiReviewSegment } from './markdownAiReview';
import { renderMarkdown } from './markdownRenderer';
import { buildAiReviewPreview } from './textDiff';
import { createStreamRenderBatch } from './streamRenderBatch';

type Locale = 'en' | 'zh';

interface AiRange {
	from: number;
	to: number;
}

export interface NoteChatOptions {
	onError: (error: unknown) => void;
	onTitleChange?: (title: string) => void;
	noteTitle?: () => string;
	noteId?: string;
}

let activeNoteChatClose: (() => void) | null = null;

export const MAX_NOTE_CHAT_CONTEXT_CHARACTERS = 90_000;

export function buildNumberedNoteContext(
	text: string,
	startLine = 1,
	sourceTruncated = false,
): { editableContext: string; numberedContext: string; truncated: boolean } {
	let editableContext = '';
	let numberedContext = '';
	let cursor = 0;
	let lineNumber = startLine;
	let first = true;
	let truncated = sourceTruncated;
	while (cursor <= text.length) {
		const newline = text.indexOf('\n', cursor);
		const end = newline < 0 ? text.length : newline;
		const line = text.slice(cursor, end);
		const separator = first ? '' : '\n';
		const prefix = `${lineNumber}: `;
		const available = Math.min(
			MAX_NOTE_CHAT_CONTEXT_CHARACTERS - editableContext.length - separator.length,
			MAX_NOTE_CHAT_CONTEXT_CHARACTERS - numberedContext.length - separator.length - prefix.length,
		);
		if (available < line.length || available < 0) {
			if (available > 0) {
				editableContext += separator + line.slice(0, available);
				numberedContext += separator + prefix + line.slice(0, available);
			}
			truncated = true;
			break;
		}
		editableContext += separator + line;
		numberedContext += separator + prefix + line;
		first = false;
		if (newline < 0) break;
		cursor = newline + 1;
		lineNumber += 1;
	}
	if (truncated) {
		const marker = '\n[Context truncated; select a smaller range to include the omitted text.]';
		numberedContext = numberedContext.slice(0, MAX_NOTE_CHAT_CONTEXT_CHARACTERS - marker.length) + marker;
	}
	return { editableContext, numberedContext, truncated };
}

export async function updateLatestChangeWithRetry(
	noteId: string,
	chatId: string,
	latestChange: NoteChatChange | null,
	update: typeof api.updateNoteAiChat = api.updateNoteAiChat.bind(api),
	delay: (milliseconds: number) => Promise<void> = (milliseconds) =>
		new Promise((resolve) => window.setTimeout(resolve, milliseconds)),
): Promise<NoteChatSession> {
	for (let attempt = 0; ; attempt += 1) {
		try {
			// The streaming endpoint archives messages. This patch owns only the
			// review state so concurrent archive completion cannot duplicate turns.
			return await update(noteId, chatId, { latestChange });
		} catch (error) {
			if (!(error instanceof ApiError) || ![404, 409].includes(error.status) || attempt >= 3) throw error;
			await delay(100 * 2 ** attempt);
		}
	}
}

export function citationExcerptFromContext(
	context: string,
	contextStartLine: number,
	citation: Pick<AiCitation, 'startLine' | 'endLine'>,
): string {
	const first = citation.startLine - contextStartLine;
	const last = citation.endLine - contextStartLine;
	if (first < 0 || last < first) return '';
	return context
		.split('\n')
		.slice(first, last + 1)
		.join('\n')
		.trim();
}

export function bindNoteContextChat(
	view: EditorView,
	host: HTMLElement,
	locale: Locale,
	options: NoteChatOptions,
): () => void {
	const root = host.closest<HTMLElement>('.note-editor');
	const compose = root?.querySelector<HTMLElement>('[data-note-compose]');
	const trigger = root?.querySelector<HTMLButtonElement>('[data-note-ai-chat]');
	if (!root || !trigger || !compose) return () => {};
	const noteId = options.noteId || root.dataset.noteEditorId || 'unknown';
	const zh = locale === 'zh';
	const t = (zhText: string, enText: string): string => (zh ? zhText : enText);
	let panel: HTMLElement | null = null;
	let sheet: BottomSheetHandle | null = null;
	let controller: AbortController | null = null;
	/** Freeze the exact submitted context so edits never leak into a wider live range. */
	let chatRange: AiRange = { from: 0, to: 0 };
	interface ChatReview {
		undoFrom: number;
		undoTo: number;
		original: string;
		generated: string;
		segments: AiReviewSegment[];
		diffVisible: boolean;
		button?: HTMLButtonElement;
	}
	let review: ChatReview | null = null;
	let reviewDocument: typeof view.state.doc | null = null;
	const reviewBarId = 'chat-review';
	const removeReviewBar = () => root.querySelector(`[data-chat-review="${reviewBarId}"]`)?.remove();
	const discardChatReview = () => {
		removeReviewBar();
		if (!review) return;
		if (view.state.doc !== reviewDocument) {
			// Never overwrite a manual edit made while the review was open.
			review = null;
			reviewDocument = null;
			clearAiReview(view);
			return;
		}
		clearAiReview(view);
		view.dispatch({
			changes: { from: review.undoFrom, to: review.undoTo, insert: review.original },
			annotations: Transaction.userEvent.of('input'),
		});
		review = null;
		reviewDocument = null;
	};
	const close = () => {
		controller?.abort();
		controller = null;
		discardChatReview();
		if (panel) {
			sheet?.destroy();
			sheet = null;
			panel.classList.add('is-closing');
			const closing = panel;
			root.classList.remove('note-ai-sidebar-open');
			let removed = false;
			const removeClosingPanel = () => {
				if (removed) return;
				removed = true;
				closing.remove();
			};
			const onAnimationEnd = (event: AnimationEvent) => {
				if (event.target !== closing) return;
				closing.removeEventListener('animationend', onAnimationEnd);
				removeClosingPanel();
			};
			closing.addEventListener('animationend', onAnimationEnd);
			if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) removeClosingPanel();
			else window.setTimeout(removeClosingPanel, 220);
		} else root.classList.remove('note-ai-sidebar-open');
		panel = null;
		trigger.classList.remove('active');
		trigger.setAttribute('aria-expanded', 'false');
		if (activeNoteChatClose === close) activeNoteChatClose = null;
	};
	const open = async (requestedSessionId?: string, initialPrompt = '', requestedMode?: 'edit' | 'ask') => {
		if (panel) {
			close();
			if (!requestedSessionId) return;
		}
		activeNoteChatClose?.();
		activeNoteChatClose = close;
		const selection = view.state.selection.main;
		const hasSelection = !selection.empty;
		const documentLength = view.state.doc.length;
		const contextFrom = hasSelection ? selection.from : 0;
		const contextTo = hasSelection ? selection.to : documentLength;
		const sampledTo = Math.min(contextTo, contextFrom + MAX_NOTE_CHAT_CONTEXT_CHARACTERS + 1);
		const initialContext = buildNumberedNoteContext(
			view.state.sliceDoc(contextFrom, sampledTo),
			hasSelection ? view.state.doc.lineAt(selection.from).number : 1,
			sampledTo < contextTo,
		);
		let contextText = initialContext.editableContext;
		let numberedContext = initialContext.numberedContext;
		let contextTruncated = initialContext.truncated;
		let contextStartLine = hasSelection ? view.state.doc.lineAt(selection.from).number : 1;
		let contextDocument = view.state.doc;
		let sessionRevision = 0;
		let historyLoading = true;
		const startLine = contextStartLine;
		const endLine = hasSelection
			? view.state.doc.lineAt(Math.max(selection.from, selection.to - 1)).number
			: view.state.doc.lines;
		const baseContextLabel = hasSelection
			? t(`已选 ${endLine - startLine + 1} 行`, `${endLine - startLine + 1} selected lines`)
			: options.noteTitle?.() || t('当前便签', 'Current note');
		const contextLabel = contextTruncated ? `${baseContextLabel} · ${t('已截断', 'truncated')}` : baseContextLabel;
		const contextKey = `${selection.from}:${selection.to}:${documentLength}:${contextText.slice(0, 80)}`;
		chatRange = hasSelection ? { from: selection.from, to: selection.to } : { from: 0, to: documentLength };
		const quickAction = (prompt: string, mode: 'ask' | 'edit', label: string, icon: string) =>
			controlButtonMarkup({
				content: `${iconMarkup(icon)}<span>${html(label)}</span>`,
				attributes: { 'data-chat-quick': prompt, 'data-chat-quick-mode': mode },
			});
		const welcomeHtml = () => `<section class="note-ai-chat-welcome">
			<span class="note-ai-welcome-mark"><i data-lucide="sparkles"></i></span>
			<h2>${hasSelection ? t('处理选中内容', 'Work with the selection') : t('处理当前便签', 'Work with this note')}</h2>
			<div class="note-ai-quick-actions">
				${quickAction(t('用一句话概括主旨，再列出关键依据和未决问题，标明出处。', 'State the main point in one sentence, then list evidence and open questions with sources.'), 'ask', t('总结要点', 'Summarize'), 'list-collapse')}
				${quickAction(t('提取尚未完成的待办，按任务、负责人、截止时间列出。缺失字段写“未注明”，没有待办时直接说明。', 'List outstanding tasks, owners and deadlines. Mark missing values as unspecified. Say if there are no tasks.'), 'ask', t('提取待办', 'Extract tasks'), 'list-checks')}
				${quickAction(t('核对日期、数字、术语和前后结论，列出有依据的矛盾及各自出处。没有发现时直接说明。', 'Check dates, figures, terminology and conclusions for contradictions. Cite both passages or say none were found.'), 'ask', t('检查前后矛盾', 'Check consistency'), 'book-open')}
				${quickAction(t('按现有内容整理 Markdown 标题和层级，保留全部事实、链接和代码，避免改写原句。', 'Organize the existing content under Markdown headings. Retain all facts, links, code and original wording.'), 'edit', t('整理结构', 'Organize sections'), 'list-tree')}
				${quickAction(t('只修正错别字、语法和标点，保留作者的语气与 Markdown 格式。', 'Correct spelling, grammar and punctuation only. Preserve voice and Markdown formatting.'), 'edit', t('校对文字', 'Proofread'), 'spell-check')}
				${quickAction(t('接着末尾写一段，沿用当前语气与格式，避免重复或虚构具体数据。', 'Append one paragraph in the same voice and format without repeating text or inventing figures.'), 'edit', t('继续创作', 'Continue writing'), 'pencil-line')}
			</div>
		</section>`;
		let sessions: NoteChatSession[] = [];
		/** Chat mode is a permission only: ask is read-only, edit may propose edits; both remember their model. */
		let chatMode: 'edit' | 'ask' = requestedMode ?? aiChatMode();
		let selectedModel = aiModelForAction(chatMode === 'edit' ? 'rewrite' : 'chat');
		let session: NoteChatSession = {
			id: crypto.randomUUID(),
			title: t('新对话', 'New chat'),
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			contextKey,
			contextLabel,
			messages: [],
		};
		const saveLatestChange = (change: NoteChatChange | null) => {
			const target = session;
			target.latestChange = change ?? undefined;
			if (!sessions.some((item) => item.id === target.id)) return;
			target.updatedAt = new Date().toISOString();
			return updateLatestChangeWithRetry(noteId, target.id, change).then((saved) => {
				// This response owns review metadata only. Replacing the active
				// session here can switch chats or discard a newer local turn.
				if (target.latestChange === (change ?? undefined)) target.updatedAt = saved.updatedAt;
				return saved;
			});
		};
		panel = document.createElement('aside');
		const openedPanel = panel;
		const isOpen = () => panel === openedPanel && openedPanel.isConnected;
		panel.className = 'note-ai-chat-panel workspace-rail workspace-rail-right';
		panel.setAttribute('aria-label', t('AI 对话', 'AI conversation'));
		panel.innerHTML = `<header class="note-ai-chat-head workspace-rail-head">
			${selectMarkup({ attributes: { 'data-chat-history': true, title: t('历史对话', 'Chat history'), 'aria-label': t('历史对话', 'Chat history') } })}
			<span class="toolbar-spacer"></span>
			${iconButtonMarkup({ icon: 'message-circle-plus', label: t('新建对话', 'New chat'), attributes: { 'data-chat-new': true } })}
			${iconButtonMarkup({ icon: 'x', label: t('关闭 AI', 'Close AI'), attributes: { 'data-chat-close': true } })}
		</header>
		<div class="note-ai-chat-messages" data-chat-messages data-bottom-sheet-scroll>${welcomeHtml()}</div>
		<div class="note-ai-chat-composer">
			<div class="note-ai-context-chip"><i data-lucide="${hasSelection ? 'text-select' : 'file-text'}"></i><span>${html(contextLabel)}</span></div>
			<div class="note-ai-chat-input-row">${textareaMarkup({ attributes: { rows: 1, 'data-chat-input': true, placeholder: t('使用 AI 处理当前内容…', 'Ask AI about this content…'), 'aria-label': t('向 AI 提问', 'Ask AI') } })}</div>
			<div class="note-ai-chat-footer">${iconButtonMarkup({ icon: 'sliders-horizontal', label: t('编辑或询问', 'Edit or ask'), attributes: { 'data-chat-settings': true } })}${selectMarkup({ className: 'note-ai-mode', attributes: { 'data-chat-mode': true, 'aria-label': t('AI 模式', 'AI mode') }, options: `${optionMarkup({ value: 'edit', label: t('编辑', 'Edit') })}${optionMarkup({ value: 'ask', label: t('询问', 'Ask') })}` })}<span class="toolbar-spacer"></span>${selectMarkup({ className: 'note-ai-model', attributes: { 'data-chat-model': true, 'aria-label': t('选择模型', 'Choose model') } })}${iconButtonMarkup({ icon: 'arrow-up', label: t('提交', 'Submit'), className: 'ai-send', attributes: { 'data-chat-send': true } })}</div>
		</div>`;
		compose.querySelector(`[data-chat-review="${reviewBarId}"]`)?.remove();
		root.append(panel);
		sheet = mountBottomSheet(panel, close);
		root.classList.add('note-ai-sidebar-open');
		paintIcons(panel);
		trigger.classList.add('active');
		trigger.setAttribute('aria-expanded', 'true');
		const messagesNode = panel.querySelector<HTMLElement>('[data-chat-messages]')!;
		const composer = panel.querySelector<HTMLElement>('.note-ai-chat-composer')!;
		const input = panel.querySelector<HTMLTextAreaElement>('[data-chat-input]')!;
		const send = panel.querySelector<HTMLButtonElement>('[data-chat-send]')!;
		const modeSelect = panel.querySelector<HTMLSelectElement>('[data-chat-mode]')!;
		const modelSelect = panel.querySelector<HTMLSelectElement>('[data-chat-model]')!;
		const setGenerating = (generating: boolean) => {
			send.disabled = false;
			send.title = generating ? t('停止生成', 'Stop generating') : t('提交', 'Submit');
			send.setAttribute('aria-label', send.title);
			send.innerHTML = iconMarkup(generating ? 'square' : 'arrow-up');
			paintIcons(send);
		};
		modeSelect.value = chatMode;
		populateModelSelect(modelSelect, availableAiModels(), selectedModel, t);
		enhanceSelect(modelSelect, {
			className: 'note-ai-model-select',
			menuMinWidth: 300,
			searchable: true,
			searchPlaceholder: t('搜索模型…', 'Search models…'),
			getOptionVisual: (option) => providerLogoElement(option.value),
		});
		modelSelect.addEventListener('change', () => {
			selectedModel = modelSelect.value || selectedModel;
			saveAiModelForAction(chatMode === 'edit' ? 'rewrite' : 'chat', selectedModel);
		});
		const settingsButton = panel.querySelector<HTMLButtonElement>('[data-chat-settings]')!;
		const modeDropdown = enhanceSelect(modeSelect, {
			className: 'note-ai-mode-select',
			hideTrigger: true,
			getAnchor: () => settingsButton,
			getOptionIcon: (option) => (option.value === 'edit' ? Pencil : MessageCircle),
		});
		modeSelect.addEventListener('change', () => {
			if (review) acceptChatReview();
			chatMode = modeSelect.value === 'ask' ? 'ask' : 'edit';
			saveAiChatMode(chatMode);
			selectedModel = aiModelForAction(chatMode === 'edit' ? 'rewrite' : 'chat');
			if ([...modelSelect.options].some((option) => option.value === selectedModel)) {
				modelSelect.value = selectedModel;
				modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
			}
			if (!conversation.length && !input.value.trim()) {
				messagesNode.innerHTML = welcomeHtml();
				paintIcons(messagesNode);
				bindWelcomeActions();
			}
		});
		settingsButton.addEventListener('click', () => modeDropdown.open());
		send.disabled = true;
		const historySelect = panel.querySelector<HTMLSelectElement>('[data-chat-history]')!;
		let conversation = session.messages;
		let historyDropdown: CustomSelectHandle;
		const newChatValue = '__new__';
		const isNewSession = () => !sessions.some((item) => item.id === session.id);
		const paintHistory = () => {
			historySelect.replaceChildren(
				new Option(t('新建 AI 对话', 'New AI chat'), newChatValue, false, isNewSession()),
				...sessions.map(
					(item) => new Option(item.title || t('未命名对话', 'Untitled chat'), item.id, false, item.id === session.id),
				),
			);
			historyDropdown?.refresh();
		};
		const jumpToCitation = (citation: AiCitation) => {
			const firstLine = view.state.doc.line(Math.min(view.state.doc.lines, citation.startLine));
			const lastLine = view.state.doc.line(Math.min(view.state.doc.lines, citation.endLine));
			view.dispatch({
				effects: EditorView.scrollIntoView(firstLine.from, { y: 'center' }),
			});
			showEditorHighlight(view, firstLine.from, lastLine.to, 'transient');
		};
		const openCitations = (citations: AiCitation[], snapshot: { context: string; startLine: number }) => {
			const dialog = createModalDialog('medium', 'note-ai-citations-dialog');
			dialog.setAttribute('aria-labelledby', 'note-ai-citations-title');
			dialog.innerHTML = `<div class="note-ai-citations-shell"><header><div><h2 id="note-ai-citations-title">${t('引用内容', 'Sources')}</h2><p>${t(`${citations.length} 处原文`, `${citations.length} source${citations.length === 1 ? '' : 's'}`)}</p></div>${iconButtonMarkup({ icon: 'x', label: t('关闭', 'Close'), attributes: { 'data-citations-close': true } })}</header><div class="note-ai-citations"></div></div>`;
			const sources = dialog.querySelector<HTMLElement>('.note-ai-citations')!;
			for (const citation of citations) {
				const excerpt = citationExcerptFromContext(snapshot.context, snapshot.startLine, citation);
				if (!excerpt) continue;
				const button = createButtonElement({ className: 'note-ai-citation' });
				button.innerHTML = `<span><i data-lucide="quote"></i>${t('引用', 'Source')} ${citation.index} · ${t('第', 'Lines ')}${citation.startLine}${citation.endLine === citation.startLine ? '' : `-${citation.endLine}`}${zh ? ' 行' : ''}</span><blockquote></blockquote>`;
				button.querySelector('blockquote')!.textContent = excerpt;
				button.addEventListener('click', () => jumpToCitation(citation));
				sources.append(button);
			}
			showModalDialog(dialog, { dismissOnBackdrop: true });
			paintIcons(dialog);
			dialog.querySelector('[data-citations-close]')?.addEventListener('click', () => dialog.close());
		};
		const renderAnswer = (
			node: HTMLElement,
			answer: string,
			snapshot = { context: contextText, startLine: contextStartLine },
		) => {
			const envelope = parseChatAiEnvelope(answer);
			if (envelope.kind === 'edit') {
				node.innerHTML = `<div class="ai-review-note">${t('AI 已生成待检查的修改。', 'AI prepared edits for review.')}</div>`;
				return;
			}
			const parsed = parseAiCitations(envelope.content);
			node.innerHTML = `<article class="ai-markdown-preview">${renderMarkdown(parsed.markdown)}</article>`;
			if (!parsed.citations.length) return;
			node.querySelectorAll<HTMLAnchorElement>('a[href^="#note-ai-cite-"]').forEach((link) => {
				const index = Number(link.getAttribute('href')?.split('-').at(-1));
				const citation = parsed.citations.find((item) => item.index === index);
				if (!citation) return;
				link.classList.add('note-ai-citation-ref');
				link.title = t('跳转到引用原文', 'Jump to source');
				link.addEventListener('click', (event) => {
					event.preventDefault();
					event.stopPropagation();
					jumpToCitation(citation);
				});
			});
			const trigger = createButtonElement({ className: 'note-ai-citations-trigger' });
			trigger.innerHTML = `<i data-lucide="quote"></i><span>${t('查看引用', 'View sources')} · ${parsed.citations.length}</span>`;
			trigger.addEventListener('click', () => openCitations(parsed.citations, snapshot));
			node.append(trigger);
			paintIcons(trigger);
		};
		const renderLatestChange = (node: HTMLElement) => {
			const change = session.latestChange;
			if (!change) return;
			const status = document.createElement('div');
			status.className = 'note-ai-change-status';
			if (change.status === 'reverted') {
				status.textContent = t('更改已撤销', 'Change reverted');
				node.append(status);
				return;
			}
			const button = createButtonElement({ className: 'note-ai-change-revert' });
			button.innerHTML = `<i data-lucide="rotate-ccw"></i><span>${t('撤销更改', 'Revert change')}</span>`;
			button.title = t('撤销最近一条更改', 'Revert the latest change');
			button.addEventListener('click', () => {
				if (!canSafelyRevert(view.state.doc.toString(), change)) {
					options.onError(
						new Error(
							t(
								'当前内容已被手动修改，无法安全撤销。',
								'The note changed after this edit, so it cannot be safely reverted.',
							),
						),
					);
					return;
				}
				view.dispatch({
					changes: { from: change.from, to: change.to, insert: change.original },
					annotations: Transaction.userEvent.of('input'),
				});
				change.status = 'reverted';
				change.updatedAt = new Date().toISOString();
				void Promise.resolve(saveLatestChange(change)).catch(options.onError);
				renderConversation();
			});
			node.append(button);
			paintIcons(button);
		};
		let bindWelcomeActions = () => {};
		const renderConversation = () => {
			messagesNode.innerHTML = '';
			if (!conversation.length) {
				// Keep the empty-state prompts only when there is no draft text either.
				if (!input.value.trim()) {
					messagesNode.innerHTML = welcomeHtml();
					paintIcons(messagesNode);
					bindWelcomeActions();
				}
				return;
			}
			for (const [index, message] of conversation.entries()) {
				const node = document.createElement('div');
				node.className = `note-ai-chat-message ${message.role}`;
				if (message.role === 'user') node.textContent = message.content;
				else {
					renderAnswer(node, message.content);
					if (message.thinking) {
						const thinking = document.createElement('div');
						thinking.className = 'note-ai-thinking-detail';
						thinking.textContent = message.thinking;
						node.append(thinking);
					}
					if (index === conversation.length - 1) renderLatestChange(node);
				}
				messagesNode.append(node);
			}
			messagesNode.scrollTop = messagesNode.scrollHeight;
		};
		const createSession = () => {
			discardChatReview();
			controller?.abort();
			controller = null;
			sessionRevision += 1;
			setGenerating(false);
			session = {
				id: crypto.randomUUID(),
				title: t('新对话', 'New chat'),
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				contextKey,
				contextLabel,
				messages: [],
			};
			conversation = session.messages;
			paintHistory();
			renderConversation();
			input.focus();
		};
		const reviewIsCurrent = () => {
			if (!review || view.state.doc === reviewDocument) return true;
			options.onError(
				new Error(t('正文已被修改，请关闭审阅后重新生成。', 'The note changed. Close the review and generate again.')),
			);
			return false;
		};
		/** Toggle diff decorations: hiding them leaves clean generated text; showing restores the inline preview. */
		const toggleChatDiff = () => {
			if (!review || !reviewIsCurrent()) return;
			review.diffVisible = !review.diffVisible;
			if (review.diffVisible) {
				const preview = buildAiReviewPreview(review.original, review.generated);
				view.dispatch({
					changes: { from: review.undoFrom, to: review.undoTo, insert: preview.text },
					annotations: Transaction.userEvent.of('input'),
				});
				review.undoTo = review.undoFrom + preview.text.length;
				showAiReview(view, review.segments);
			} else {
				clearAiReview(view);
				view.dispatch({
					changes: { from: review.undoFrom, to: review.undoTo, insert: review.generated },
					annotations: Transaction.userEvent.of('input'),
				});
				review.undoTo = review.undoFrom + review.generated.length;
			}
			reviewDocument = view.state.doc;
			if (review.button) {
				const label = review.diffVisible ? t('隐藏差异', 'Hide diff') : t('查看差异', 'Show diff');
				review.button.title = label;
				review.button.setAttribute('aria-label', label);
				review.button.setAttribute('aria-pressed', String(review.diffVisible));
				review.button.innerHTML = `<i data-lucide="${review.diffVisible ? 'eye-off' : 'diff'}"></i>`;
				paintIcons(review.button);
			}
		};
		/** Accept the pending review: keep the generated text, drop deleted spans, close the bar. */
		const acceptChatReview = () => {
			if (!review || !reviewIsCurrent()) return;
			const acceptedFrom = review.undoFrom;
			const acceptedText = review.generated;
			if (review.diffVisible) {
				clearAiReview(view);
				view.dispatch({
					changes: { from: review.undoFrom, to: review.undoTo, insert: acceptedText },
					annotations: Transaction.userEvent.of('input'),
				});
			}
			chatRange = { from: acceptedFrom, to: acceptedFrom + acceptedText.length };
			contextDocument = view.state.doc;
			clearAiReview(view);
			review = null;
			reviewDocument = null;
			removeReviewBar();
		};
		/** Keep the original context and insert the AI result below it. */
		const insertChatBelow = () => {
			if (!review || !reviewIsCurrent()) return;
			clearAiReview(view);
			const original = review.original;
			const generated = review.generated.trimEnd();
			const separator = !original ? '' : original.endsWith('\n\n') ? '' : original.endsWith('\n') ? '\n' : '\n\n';
			const combined = `${original}${separator}${generated}`;
			const insertedFrom = review.undoFrom + original.length + separator.length;
			view.dispatch({
				changes: { from: review.undoFrom, to: review.undoTo, insert: combined },
				selection: { anchor: insertedFrom + generated.length },
				annotations: Transaction.userEvent.of('input'),
				scrollIntoView: true,
			});
			markNewContent(view, insertedFrom, insertedFrom + generated.length);
			chatRange = { from: review.undoFrom, to: review.undoFrom + combined.length };
			contextDocument = view.state.doc;
			review = null;
			reviewDocument = null;
			removeReviewBar();
		};
		/**
		 * Edit mode: default to an inline diff, then offer a fixed review bar
		 * (show/hide diff, revert, insert below, done) above the composer.
		 */
		const addReviewActions = (answerNode: HTMLElement, rawAnswer: string) => {
			removeReviewBar();
			const original = contextText;
			const envelope = parseChatAiEnvelope(rawAnswer);
			if (envelope.kind !== 'edit') return;
			const applied = applyChatEditPatches(original, envelope.content);
			if (!applied.ok) {
				answerNode.innerHTML = `<div class="ai-review-note">${t(
					'AI 返回的修改无法与原文安全匹配，因此没有应用。请重试或缩小修改范围。',
					'The edits could not be matched safely, so nothing was applied. Retry or narrow the request.',
				)}</div>`;
				return;
			}
			const generated = applied.markdown;
			if (generated === original) {
				answerNode.innerHTML = `<div class="ai-review-note">${t('AI 没有生成实际改动。', 'AI did not produce any changes.')}</div>`;
				return;
			}
			const preview = buildAiReviewPreview(original, generated);
			const segments = mapChatSegments(preview.segments, chatRange.from);
			view.dispatch({
				changes: { from: chatRange.from, to: chatRange.to, insert: preview.text },
				annotations: Transaction.userEvent.of('input'),
			});
			reviewDocument = view.state.doc;
			review = {
				undoFrom: chatRange.from,
				undoTo: chatRange.from + preview.text.length,
				original,
				generated,
				segments,
				diffVisible: true,
			};
			void Promise.resolve(
				saveLatestChange({
					from: chatRange.from,
					to: chatRange.from + generated.length,
					original,
					generated,
					status: 'active',
					updatedAt: new Date().toISOString(),
				}),
			).catch(options.onError);
			showAiReview(view, segments);
			const bar = document.createElement('div');
			bar.className = 'note-ai-chat-review';
			bar.dataset.chatReview = reviewBarId;
			bar.innerHTML = `<span class="note-ai-chat-review-label">${t('已更新', 'Updated')}</span>
				${iconButtonMarkup({ icon: 'eye-off', label: t('隐藏差异', 'Hide diff'), attributes: { 'data-review-diff': true, 'aria-pressed': true } })}
				${iconButtonMarkup({ icon: 'rotate-ccw', label: t('撤销更改', 'Revert changes'), attributes: { 'data-review-revert': true } })}
				${iconButtonMarkup({ icon: 'plus', label: t('在下面插入', 'Insert below'), attributes: { 'data-review-below': true } })}
				<span class="toolbar-spacer"></span>
				${buttonMarkup({ label: t('完成', 'Done'), tone: 'primary', attributes: { 'data-review-accept': true } })}`;
			composer.prepend(bar);
			paintIcons(bar);
			review.button = bar.querySelector<HTMLButtonElement>('[data-review-diff]')!;
			review.button.addEventListener('click', toggleChatDiff);
			bar.querySelector('[data-review-revert]')?.addEventListener('click', () => {
				if (!review || !reviewIsCurrent()) return;
				const change = session.latestChange;
				discardChatReview();
				contextDocument = view.state.doc;
				if (change) {
					change.status = 'reverted';
					change.updatedAt = new Date().toISOString();
					void Promise.resolve(saveLatestChange(change)).catch(options.onError);
					renderConversation();
				}
			});
			bar.querySelector('[data-review-below]')?.addEventListener('click', insertChatBelow);
			bar.querySelector('[data-review-accept]')?.addEventListener('click', acceptChatReview);
		};
		/** Re-read the submitted range for questions and edits so each turn builds on the current document. */
		const refreshContext = (editing: boolean): boolean => {
			if (!reviewIsCurrent()) return false;
			if (review && !editing) {
				options.onError(
					new Error(
						t(
							'请先确认或撤销当前修改，再询问正文。',
							'Accept or revert the pending changes before asking about the note.',
						),
					),
				);
				return false;
			}
			if (review) acceptChatReview();
			if (hasSelection && view.state.doc !== contextDocument) {
				options.onError(
					new Error(
						t(
							'所选上下文已被修改，请重新打开对话以选择当前内容。',
							'The selected context changed. Reopen the chat to use the current selection.',
						),
					),
				);
				return false;
			}
			if (!hasSelection) chatRange = { from: 0, to: view.state.doc.length };
			contextDocument = view.state.doc;
			const contextTo = Math.min(chatRange.to, view.state.doc.length);
			const sampledTo = Math.min(contextTo, chatRange.from + MAX_NOTE_CHAT_CONTEXT_CHARACTERS + 1);
			const firstLine = view.state.doc.lineAt(chatRange.from).number;
			contextStartLine = firstLine;
			const built = buildNumberedNoteContext(
				view.state.sliceDoc(chatRange.from, sampledTo),
				firstLine,
				sampledTo < contextTo,
			);
			contextText = built.editableContext;
			numberedContext = built.numberedContext;
			contextTruncated = built.truncated;
			const chip = openedPanel.querySelector('.note-ai-context-chip span');
			if (chip)
				chip.textContent = contextTruncated ? `${baseContextLabel} · ${t('已截断', 'truncated')}` : baseContextLabel;
			if (editing && contextTruncated) {
				options.onError(
					new Error(
						t(
							`编辑上下文超过 ${formatNumber(MAX_NOTE_CHAT_CONTEXT_CHARACTERS, undefined, locale)} 个字符，请先选择较小的范围。`,
							`The editable context exceeds ${formatNumber(MAX_NOTE_CHAT_CONTEXT_CHARACTERS, undefined, locale)} characters. Select a smaller range first.`,
						),
					),
				);
			}
			return !editing || !contextTruncated;
		};
		const submit = async () => {
			const question = input.value.trim();
			if (!question || controller || historyLoading || !isOpen()) return;
			const requestMode = chatMode;
			if (!refreshContext(requestMode === 'edit')) return;
			input.value = '';
			input.style.height = '';
			// Drop the empty-state prompts as soon as a real turn starts.
			messagesNode.querySelector('.note-ai-chat-welcome')?.remove();
			conversation.push({ role: 'user', content: question });
			if (conversation.length === 1) session.title = question.replace(/\s+/g, ' ').slice(0, 36);
			paintHistory();
			const userNode = document.createElement('div');
			userNode.className = 'note-ai-chat-message user';
			userNode.textContent = question;
			const answerNode = document.createElement('div');
			answerNode.className = 'note-ai-chat-message assistant';
			answerNode.innerHTML = `<div class="ai-thinking" role="status">${spinnerMarkup}<span>${requestMode === 'edit' ? t('正在修改…', 'Editing…') : t('正在查找原文…', 'Reading the note…')}</span></div>`;
			messagesNode.append(userNode, answerNode);
			messagesNode.scrollTop = messagesNode.scrollHeight;
			const requestController = new AbortController();
			const requestSession = session;
			const requestDocument = view.state.doc;
			const isCurrentRequest = () =>
				isOpen() && controller === requestController && session === requestSession && !requestController.signal.aborted;
			controller = requestController;
			setGenerating(true);
			let answer = '';
			const citationSnapshot = { context: contextText, startLine: contextStartLine };
			const answerRender = createStreamRenderBatch((value) => {
				renderAnswer(answerNode, value, citationSnapshot);
				messagesNode.scrollTop = messagesNode.scrollHeight;
			});
			try {
				await api.ai(
					{
						model: selectedModel,
						action: 'chat',
						mode: requestMode,
						text: question,
						context: numberedContext,
						...(requestMode === 'edit' ? { editableContext: contextText } : {}),
						noteId,
						conversationId: session.id,
						contextKey,
						contextLabel,
						thinking:
							requestMode === 'edit'
								? t('思考完毕，已生成可检查的修改。', 'Thinking complete. Edits are ready to review.')
								: t('已完成内容分析。', 'Content analysis complete.'),
					},
					(token) => {
						if (!isCurrentRequest()) return;
						answer += token;
						answerRender.update(answer);
					},
					requestController.signal,
				);
				if (!isCurrentRequest()) {
					answerRender.cancel();
					return;
				}
				answerRender.flush();
				if (!answer.trim()) throw new Error(t('AI 没有返回内容', 'AI returned no content'));
				conversation.push({
					role: 'assistant',
					content: answer,
					thinking:
						requestMode === 'edit'
							? t('思考完毕，已生成可检查的修改。', 'Thinking complete. Edits are ready to review.')
							: t('已完成内容分析。', 'Content analysis complete.'),
				});
				sessions = [session, ...sessions.filter((item) => item.id !== session.id)];
				paintHistory();
				renderAnswer(answerNode, answer, citationSnapshot);
				if (requestMode === 'edit') {
					if (view.state.doc !== requestDocument) {
						options.onError(
							new Error(
								t(
									'生成期间正文已被修改，AI 修改未应用。',
									'The note changed during generation, so the AI edits were not applied.',
								),
							),
						);
					} else addReviewActions(answerNode, answer);
				}
			} catch (error) {
				answerRender.cancel();
				if (requestController.signal.aborted) {
					answerNode.innerHTML = `<div class="ai-review-note">${t('已停止生成', 'Generation stopped')}</div>`;
					return;
				}
				answerNode.innerHTML = `<div class="ai-error"><span>${t('回答失败', 'Could not answer.')}</span>${buttonMarkup({ label: t('重试', 'Retry'), icon: 'rotate-ccw', attributes: { 'data-ai-retry': true } })}</div>`;
				paintIcons(answerNode);
				answerNode.querySelector('[data-ai-retry]')?.addEventListener('click', () => {
					answerNode.remove();
					userNode.remove();
					const last = conversation.at(-1);
					if (last?.role === 'user' && last.content === question) conversation.pop();
					input.value = question;
					void submit();
				});
				options.onError(new Error(errorMessage(error, 'ai')));
			} finally {
				if (controller === requestController) {
					controller = null;
					setGenerating(false);
				}
			}
		};
		bindWelcomeActions = () => {
			messagesNode.querySelectorAll<HTMLButtonElement>('[data-chat-quick]').forEach((button) => {
				button.addEventListener('click', () => {
					const nextMode = button.dataset.chatQuickMode === 'edit' ? 'edit' : 'ask';
					if (modeSelect.value !== nextMode) {
						modeSelect.value = nextMode;
						modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
					}
					input.value = button.dataset.chatQuick ?? '';
					void submit();
				});
			});
		};
		historyDropdown = enhanceSelect(historySelect, {
			className: 'note-ai-history-select',
			menuMinWidth: 280,
			getActions: (option) =>
				option.value === newChatValue
					? []
					: [
							{ id: 'rename', label: t('重命名', 'Rename'), icon: Pencil },
							{ id: 'delete', label: t('删除', 'Delete'), icon: Trash2, danger: true },
						],
			onAction: async (action, option) => {
				const target = sessions.find((item) => item.id === option.value);
				if (!target) return;
				if (action.id === 'rename') {
					const title = await openTextInputDialog(
						t('重命名对话', 'Rename chat'),
						t('对话名称', 'Chat name'),
						target.title,
						t('保存', 'Save'),
						t('取消', 'Cancel'),
					);
					if (!title || title === target.title) return;
					try {
						const stored = sessions.some((item) => item.id === target.id);
						if (stored) await api.renameNoteAiChat(noteId, target.id, title);
						target.title = title;
						paintHistory();
					} catch (error) {
						options.onError(error);
					}
					return;
				}
				if (
					!(await openConfirmDialog(
						t('删除这段对话？', 'Delete this chat?'),
						target.title,
						t('删除', 'Delete'),
						t('取消', 'Cancel'),
					))
				)
					return;
				try {
					const stored = sessions.some((item) => item.id === target.id);
					if (stored) await api.deleteNoteAiChat(noteId, target.id);
					sessions = sessions.filter((item) => item.id !== target.id);
					if (session.id === target.id) createSession();
					else paintHistory();
				} catch (error) {
					options.onError(error);
				}
			},
		});
		paintHistory();
		renderConversation();
		historySelect.addEventListener('change', () => {
			if (historySelect.value === newChatValue) {
				createSession();
				return;
			}
			const next = sessions.find((item) => item.id === historySelect.value);
			if (!next) return;
			controller?.abort();
			controller = null;
			sessionRevision += 1;
			setGenerating(false);
			discardChatReview();
			session = next;
			conversation = session.messages;
			renderConversation();
		});
		panel.querySelector('[data-chat-new]')?.addEventListener('click', createSession);
		panel.querySelector('[data-chat-close]')?.addEventListener('click', () => {
			if (sheet) sheet.requestClose();
			else close();
		});
		send.addEventListener('click', () => {
			if (controller) controller.abort();
			else void submit();
		});
		input.addEventListener('input', () => {
			input.style.height = 'auto';
			input.style.height = `${Math.min(120, input.scrollHeight)}px`;
			// Hide welcome prompts while the user is drafting, restore if they clear it.
			if (conversation.length) return;
			if (input.value.trim()) {
				messagesNode.querySelector('.note-ai-chat-welcome')?.remove();
				return;
			}
			if (!messagesNode.querySelector('.note-ai-chat-welcome')) {
				messagesNode.innerHTML = welcomeHtml();
				paintIcons(messagesNode);
				bindWelcomeActions();
			}
		});
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) {
				event.preventDefault();
				void submit();
			}
		});
		window.setTimeout(() => input.focus(), 0);
		try {
			const revision = sessionRevision;
			const loadedSessions = await api.noteAiChats(noteId);
			if (!isOpen()) return;
			sessions = loadedSessions;
			const matching =
				sessions.find((item) => item.id === requestedSessionId) ??
				sessions.find((item) => item.contextKey === contextKey);
			if (matching && sessionRevision === revision) {
				session = matching;
				conversation = session.messages;
			}
			paintHistory();
			renderConversation();
		} catch (error) {
			if (isOpen()) options.onError(error);
		} finally {
			historyLoading = false;
			if (isOpen()) send.disabled = false;
			if (initialPrompt.trim() && isOpen() && sessionRevision === 0) {
				input.value = initialPrompt.trim();
				input.dispatchEvent(new Event('input'));
				void submit();
			}
		}
	};
	const handleOpen = () => void open();
	const handleOpenRequested = (event: Event) => {
		const detail = (
			event as CustomEvent<{
				noteId?: string;
				conversationId?: string;
				prompt?: string;
				mode?: 'edit' | 'ask';
			}>
		).detail;
		if (detail?.noteId && detail.noteId !== noteId) return;
		void open(detail?.conversationId, detail?.prompt ?? '', detail?.mode);
	};
	trigger.addEventListener('click', handleOpen);
	root.addEventListener('r2:open-ai-chat', handleOpenRequested);
	// Keep the AI rail open while editing; only the collapse control (or unmount) closes it.
	const unregisterDisconnect = onDisconnect(root, close);
	return () => {
		trigger.removeEventListener('click', handleOpen);
		root.removeEventListener('r2:open-ai-chat', handleOpenRequested);
		unregisterDisconnect();
		close();
	};
}
