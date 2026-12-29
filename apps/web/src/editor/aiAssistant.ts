import { errorMessage } from '../i18n/errors';
import { formatNumber } from '../i18n/format';
import { Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
	aiModelForAction,
	api,
	MAX_AI_TEXT_CHARACTERS,
	type AiAction,
	type NoteChatChange,
	type NoteChatSession,
} from '../api/client';
import { clearAiReview, showAiReview } from './markdownAiReview';
import { toggleMarkdownWrap } from './markdownEditing';
import { clearSelectionHold, holdSelectionHighlight, markNewContent } from './editorHighlights';
import { buildAiReviewPreview } from './textDiff';
import { renderMarkdown } from './markdownRenderer';
import { markdownMarkerCoverage } from './markdownFormatting';
import { normalizeAiMarkdown, splitAiTitle, splitRewriteSummary } from './aiParsing';
import { paintAiIcons as paintIcons } from './aiUi';
import { onDisconnect } from '../ui/lifecycle';
import { createButtonElement } from '../ui/elements';
import {
	buttonMarkup,
	controlButtonMarkup,
	html,
	iconButtonMarkup,
	iconMarkup,
	spinnerMarkup,
	textareaMarkup,
} from '../ui/markup';
import { COMPACT_MOBILE_VIEWPORT_QUERY } from '../ui/viewport';
import { createStreamRenderBatch } from './streamRenderBatch';
import { boundedDocumentContext } from './aiContext';

export {
	applyChatEditPatches,
	canSafelyRevert,
	mapChatSegments,
	normalizeAiMarkdown,
	parseAiCitations,
	parseChatAiEnvelope,
	splitAiTitle,
	splitRewriteSummary,
} from './aiParsing';

type Locale = 'en' | 'zh';

interface AiRange {
	from: number;
	to: number;
}

export interface MarkdownAiOptions {
	onError: (error: unknown) => void;
	onTitleChange?: (title: string) => void;
	noteTitle?: () => string;
	noteId?: string;
}

/** Controller returned by {@link bindMarkdownAiAssistant}. */
export interface MarkdownAiHandle {
	/** Refresh the empty-document prompt after doc changes that skip DOM `input` events. */
	syncEmptyPrompt: () => void;
	/** Tear down listeners, floating UI, and any in-flight AI panel/review. */
	destroy: () => void;
}

const FORMAT_BUTTONS: Array<{ id: string; marker: string; icon: string; zh: string; en: string }> = [
	{ id: 'bold', marker: '**', icon: 'bold', zh: '粗体', en: 'Bold' },
	{ id: 'italic', marker: '*', icon: 'italic', zh: '斜体', en: 'Italic' },
	{ id: 'code', marker: '`', icon: 'code', zh: '行内代码', en: 'Inline code' },
	{ id: 'formula', marker: '$', icon: 'sigma', zh: '公式', en: 'Formula' },
];

const SUMMARIZE_INSTRUCTION_ZH = '概括所选内容的结论、关键依据和尚未确定的事项。只写原文能支持的内容，标注出处。';
const SUMMARIZE_INSTRUCTION_EN =
	'Summarize conclusions, supporting evidence and open questions from the selection. Cite the relevant lines.';

const POLISH_INSTRUCTIONS = {
	formal: {
		zh: '请将选中文本润色为更正式、书面的表达，保持原意与 Markdown 结构。仅修改需要调整的句子，保留专有名词、数字和链接。',
		en: 'Polish into a more formal, professional tone while preserving meaning and Markdown structure. Edit only where needed. Keep names, figures and links intact.',
	},
	concise: {
		zh: '请将选中文本润色得更简洁精炼，去掉冗余，保持原意与 Markdown 结构。仅修改需要调整的句子，保留专有名词、数字和链接。',
		en: 'Polish to be more concise and remove redundancy while preserving meaning and Markdown structure. Edit only where needed. Keep names, figures and links intact.',
	},
	witty: {
		zh: '请将选中文本润色得更轻松风趣，增强可读性，保持原意与 Markdown 结构。仅修改需要调整的句子，保留专有名词、数字和链接。',
		en: 'Polish with a lighter, witty tone while preserving meaning and Markdown structure. Edit only where needed. Keep names, figures and links intact.',
	},
} as const;

type PolishStyle = keyof typeof POLISH_INSTRUCTIONS;

export function bindMarkdownAiAssistant(
	view: EditorView,
	host: HTMLElement,
	locale: Locale,
	options: MarkdownAiOptions,
): MarkdownAiHandle {
	const zh = locale === 'zh';
	const t = (zhText: string, enText: string): string => (zh ? zhText : enText);
	const onError = options.onError;
	const editorRoot = host.closest<HTMLElement>('.note-editor');
	let chatReady: Promise<void>;
	const openChatAction = (prompt = '', mode: 'edit' | 'ask' = 'edit') => {
		removeToolbar();
		void chatReady.then(() => {
			if (!destroyed)
				editorRoot?.dispatchEvent(
					new CustomEvent('r2:open-ai-chat', { detail: { noteId: options.noteId, prompt, mode } }),
				);
		});
	};
	let panel: HTMLElement | null = null;
	let toolbar: HTMLElement | null = null;
	let trackedSelection: (AiRange & { text: string }) | null = null;
	let polishMenuBindings: AbortController | null = null;
	let toolbarFrame = 0;
	let blurTimer = 0;

	let syncEmptyPrompt = () => {};
	/** Close the open AI action panel (discards pending review). Null when none is open. */
	let closeActivePanel: (() => void) | null = null;
	let destroyed = false;
	const removePanel = () => {
		panel?.remove();
		panel = null;
		syncEmptyPrompt();
	};
	const removePolishMenu = () => {
		polishMenuBindings?.abort();
		polishMenuBindings = null;
		document.querySelector('.ai-polish-menu')?.remove();
	};
	const removeToolbar = () => {
		removePolishMenu();
		toolbar?.remove();
		toolbar = null;
	};

	const openPanel = (
		action: AiAction,
		requestText: string,
		range: AiRange,
		presetInstruction = '',
		panelOptions: { autoStart?: boolean; hideInstruction?: boolean } = {},
	) => {
		removeToolbar();
		// Close any existing panel through its close path so pending DIFF reviews are discarded.
		if (closeActivePanel) closeActivePanel();
		else removePanel();
		// Freeze the exact selected slice once; never re-read a broader range later.
		const clampedFrom = Math.max(0, Math.min(range.from, view.state.doc.length));
		const clampedTo = Math.max(clampedFrom, Math.min(range.to, view.state.doc.length));
		range = { from: clampedFrom, to: clampedTo };
		if (action === 'summarize' || action === 'polish' || action === 'rewrite') {
			requestText = view.state.sliceDoc(range.from, range.to);
		}
		// Keep a soft selection highlight while the panel steals focus.
		if (range.to > range.from) holdSelectionHighlight(view, range.from, range.to);
		else clearSelectionHold(view);
		panel = document.createElement('div');
		const openedPanel = panel;
		const isOpen = () => !destroyed && panel === openedPanel && openedPanel.isConnected;
		let expectedDocument = view.state.doc;
		const documentIsCurrent = () => {
			if (view.state.doc === expectedDocument) return true;
			onError(
				new Error(t('正文已被修改，请关闭面板后重新生成。', 'The note changed. Close the panel and generate again.')),
			);
			return false;
		};
		panel.className = 'ai-panel';
		const actionLabel = {
			generate: t('AI 写作', 'Write with AI'),
			summarize: t('AI 总结', 'Summarize'),
			polish: t('AI 润色', 'Polish'),
			rewrite: t('AI 修改', 'Edit with AI'),
			chat: t('询问 AI', 'Ask AI'),
			calendar: t('AI 日程', 'Calendar AI'),
		}[action];
		panel.innerHTML = `<div class="ai-panel-shell ai-shimmer-border">
			<header class="ai-panel-head">
				<span class="ai-mark"><i data-lucide="sparkles"></i></span>
				<span class="ai-panel-title">${actionLabel}</span>
				<span class="toolbar-spacer"></span>
				${iconButtonMarkup({ icon: 'x', label: t('关闭', 'Close'), attributes: { 'data-ai-close': true } })}
			</header>
			<div class="ai-instruction-row" data-ai-form>
				${textareaMarkup({ className: 'ai-instruction', attributes: { 'data-ai-instruction': true, rows: 1, 'aria-label': t('告诉 AI 你想写什么', 'Tell AI what you want'), placeholder: t('告诉 AI 你想做什么…', 'Tell AI what to do…') } })}
				${iconButtonMarkup({ icon: 'arrow-up', label: t('生成', 'Generate'), className: 'ai-send' })}
			</div>
			<div class="ai-result" data-ai-result hidden></div>
			<footer class="ai-panel-actions" data-ai-actions hidden>
				${iconButtonMarkup({ icon: 'rotate-ccw', label: t('重新编辑要求', 'Edit request'), attributes: { 'data-ai-edit': true } })}
				${iconButtonMarkup({ icon: 'rotate-ccw', label: t('撤销更改', 'Revert change'), attributes: { 'data-ai-revert': true, hidden: true } })}
				${buttonMarkup({ label: t('在下面插入', 'Insert below'), title: t('保留原文并在下方插入 AI 结果', 'Keep the selection and insert the AI result below'), attributes: { 'data-ai-insert-below': true, hidden: true } })}
				${iconButtonMarkup({ icon: 'message-circle', label: t('在侧栏中打开对话', 'Open conversation in sidebar'), attributes: { 'data-ai-open-chat': true, hidden: true } })}
				<span class="toolbar-spacer"></span>
				${buttonMarkup({ label: '', tone: 'primary', attributes: { 'data-ai-main': true, 'aria-live': 'polite' } })}
			</footer>
		</div>`;
		// Mount inside the compose grid so the sidebar takes real editor space.
		document.body.append(panel);
		paintIcons(panel);
		const placePanel = () => {
			if (!panel) return;
			const mobile = window.matchMedia(COMPACT_MOBILE_VIEWPORT_QUERY).matches;
			const hostRect = host.getBoundingClientRect();
			const cursorCoords = view.coordsAtPos(range.from);
			const shellWidth = Math.min(640, Math.max(280, hostRect.width - 24));
			if (mobile) {
				panel.style.left = '8px';
				panel.style.right = '8px';
				panel.style.width = 'auto';
				panel.style.top = 'auto';
				panel.style.bottom = `calc(10px + env(safe-area-inset-bottom, 0px))`;
				return;
			}
			panel.style.right = 'auto';
			panel.style.width = `${shellWidth}px`;
			panel.style.bottom = 'auto';
			const maxHeight = Math.min(window.innerHeight * 0.56, 460);
			const preferredLeft = cursorCoords ? cursorCoords.left : hostRect.left + 12;
			panel.style.left = `${Math.max(12, Math.min(preferredLeft, window.innerWidth - shellWidth - 12))}px`;
			const isReviewAction = action === 'polish' || action === 'rewrite';
			let top: number;
			if (cursorCoords) {
				top = isReviewAction ? Math.max(12, cursorCoords.top - panel.offsetHeight - 10) : cursorCoords.bottom + 10;
				if (!isReviewAction && top + maxHeight > window.innerHeight - 12)
					top = Math.max(12, cursorCoords.top - maxHeight - 10);
			} else {
				top = Math.max(12, hostRect.bottom - maxHeight - 18);
			}
			panel.style.top = `${Math.max(12, Math.min(top, window.innerHeight - 120))}px`;
		};
		placePanel();
		// Keep editor focus out of the way while typing instructions.
		panel.addEventListener('pointerdown', (event) => event.stopPropagation());
		panel.addEventListener('mousedown', (event) => event.stopPropagation());

		const form = panel.querySelector<HTMLElement>('[data-ai-form]')!;
		const input = panel.querySelector<HTMLTextAreaElement>('[data-ai-instruction]')!;
		const resultNode = panel.querySelector<HTMLElement>('[data-ai-result]')!;
		const actionsNode = panel.querySelector<HTMLElement>('[data-ai-actions]')!;
		const mainButton = panel.querySelector<HTMLButtonElement>('[data-ai-main]')!;
		const editButton = panel.querySelector<HTMLButtonElement>('[data-ai-edit]')!;
		const revertButton = panel.querySelector<HTMLButtonElement>('[data-ai-revert]')!;
		const openChatButton = panel.querySelector<HTMLButtonElement>('[data-ai-open-chat]')!;
		const insertBelowButton = panel.querySelector<HTMLButtonElement>('[data-ai-insert-below]')!;
		input.value = presetInstruction;

		type Stage = 'input' | 'busy' | 'done';
		let stage: Stage = 'input';
		let result = '';
		let streamText = '';
		let controller: AbortController | null = null;
		let review: { undoFrom: number; undoTo: number; original: string; generated: string } | null = null;
		let spaceSession: NoteChatSession | null = null;
		let spaceChange: NoteChatChange | null = null;
		let spaceSave: Promise<void> | null = null;
		const saveSpaceSession = (assistant: string, original?: string, generated?: string, from?: number, to?: number) => {
			if (!options.noteId) return;
			const now = new Date().toISOString();
			const userContent = input.value.trim() || requestText;
			const messages = [
				{ role: 'user' as const, content: userContent },
				{
					role: 'assistant' as const,
					content: assistant,
					thinking: t('思考完毕，已完成本次处理。', 'Thinking complete. This request has been processed.'),
				},
			];
			spaceSession = spaceSession
				? {
						...spaceSession,
						title: userContent.replace(/\s+/g, ' ').slice(0, 36) || actionLabel,
						updatedAt: now,
						messages,
						latestChange: undefined,
					}
				: {
						id: crypto.randomUUID(),
						title: userContent.replace(/\s+/g, ' ').slice(0, 36) || actionLabel,
						createdAt: now,
						updatedAt: now,
						contextKey: `space:${range.from}:${range.to}`,
						contextLabel: actionLabel,
						messages,
					};
			spaceChange = null;
			if (original !== undefined && generated !== undefined && from !== undefined && to !== undefined) {
				spaceChange = { from, to, original, generated, status: 'active', updatedAt: new Date().toISOString() };
				spaceSession.latestChange = spaceChange;
			}
			spaceSave = api.saveNoteAiChat(options.noteId, spaceSession).then((saved) => {
				spaceSession = saved;
				spaceChange = saved.latestChange ?? spaceChange;
			});
			void spaceSave.catch(onError);
		};
		const updateSpaceChange = (change: NoteChatChange | null) => {
			if (!spaceSession || !options.noteId) return;
			spaceSession.latestChange = change ?? undefined;
			spaceSave = (spaceSave ?? Promise.resolve())
				.then(() => api.updateNoteAiChat(options.noteId!, spaceSession!.id, { latestChange: change }))
				.then((saved) => {
					spaceSession = saved;
				});
			void spaceSave.catch(onError);
		};

		let hideInstruction = Boolean(panelOptions.hideInstruction);
		const setStage = (next: Stage) => {
			stage = next;
			form.hidden = next !== 'input' || hideInstruction;
			resultNode.hidden = next === 'input';
			actionsNode.hidden = next === 'input';
			editButton.hidden = next !== 'done';
			revertButton.hidden = !(next === 'done' && Boolean(review));
			openChatButton.hidden = !(next === 'done' && Boolean(spaceSession));
			// Polish/rewrite: accept replaces selection; insert-below keeps the selection and appends.
			insertBelowButton.hidden = !(next === 'done' && (action === 'polish' || action === 'rewrite'));
			panel?.classList.toggle('busy', next === 'busy');
			if (next === 'busy') {
				mainButton.disabled = false;
				mainButton.innerHTML = `<i data-lucide="square"></i><span>${t('终止', 'Stop')}</span>`;
			} else if (next === 'done') {
				mainButton.disabled = false;
				mainButton.innerHTML = `<i data-lucide="check"></i><span>${action === 'generate' || action === 'summarize' ? t('在下方插入', 'Insert below') : t('接受', 'Accept')}</span>`;
			}
			paintIcons(actionsNode);
			// Stage changes alter panel height (result + actions); re-anchor above/below the caret.
			placePanel();
		};

		/** Discard an in-progress review preview and restore the original selection text. */
		const discardReview = () => {
			if (!review) {
				clearAiReview(view);
				return;
			}
			clearAiReview(view);
			if (view.state.doc === expectedDocument) {
				view.dispatch({
					changes: { from: review.undoFrom, to: review.undoTo, insert: review.original },
					annotations: Transaction.userEvent.of('input'),
				});
				expectedDocument = view.state.doc;
			}
			review = null;
		};

		/** Close the panel. Pending AI review previews are always discarded (never kept as an insert). */
		const close = () => {
			controller?.abort();
			discardReview();
			clearSelectionHold(view);
			removePanel();
			if (closeActivePanel === close) closeActivePanel = null;
			view.focus();
		};
		closeActivePanel = close;

		const showResult = (value: string) => {
			try {
				resultNode.innerHTML = `<article class="ai-markdown-preview">${renderMarkdown(value)}</article>`;
			} catch {
				// Partial streams can briefly fail to parse; keep plain text so tokens still show.
				resultNode.textContent = value;
			}
			resultNode.scrollTop = resultNode.scrollHeight;
		};

		const generate = async () => {
			if (!isOpen() || !documentIsCurrent()) return;
			const instruction = input.value.trim() || presetInstruction || undefined;
			// Selection actions must operate on the frozen selection only — never the whole note.
			const selectionAction = action === 'summarize' || action === 'polish' || action === 'rewrite';
			const selectedText = selectionAction ? requestText : '';
			const request = selectionAction ? selectedText : input.value.trim() || requestText;
			if (!request.trim()) return;
			if (selectionAction && request.length > MAX_AI_TEXT_CHARACTERS) {
				onError(
					new Error(
						t(
							`所选内容超过 ${formatNumber(MAX_AI_TEXT_CHARACTERS, undefined, locale)} 个字符，请缩小选择范围。`,
							`The selection exceeds ${formatNumber(MAX_AI_TEXT_CHARACTERS, undefined, locale)} characters. Select a smaller range.`,
						),
					),
				);
				return;
			}
			controller?.abort();
			const requestController = new AbortController();
			controller = requestController;
			const isCurrentRequest = () => isOpen() && controller === requestController && !requestController.signal.aborted;
			result = '';
			streamText = '';
			setStage('busy');
			resultNode.innerHTML = `<div class="ai-thinking" role="status">${spinnerMarkup}<span>${t('正在生成…', 'Writing…')}</span></div>`;
			// Rewrite: keep a stable loading state (no token streaming in the panel).
			const streamIntoPanel = action !== 'rewrite';
			const streamRender = streamIntoPanel
				? createStreamRenderBatch((value) => showResult(normalizeAiMarkdown(value)))
				: null;
			try {
				// Generate (empty doc / blank line) may include the full note as background context.
				// Summarize / polish / rewrite only submit the selected text.
				const documentContext = selectionAction ? undefined : boundedDocumentContext(view.state.doc, range.from);
				await api.ai(
					{
						model: aiModelForAction(action),
						action,
						text: request,
						instruction: selectionAction
							? instruction
							: instruction && instruction !== request
								? instruction
								: undefined,
						context: documentContext,
					},
					(token) => {
						if (!isCurrentRequest()) return;
						streamText += token;
						streamRender?.update(streamText);
					},
					requestController.signal,
				);
				if (!isCurrentRequest()) {
					streamRender?.cancel();
					return;
				}
				streamRender?.flush();
				// Panel may have been closed (abort) or the editor remounted while the stream finished.
				if (!documentIsCurrent()) {
					setStage('input');
					return;
				}
				let note = '';
				result = normalizeAiMarkdown(streamText);
				if (action === 'rewrite') {
					const split = splitRewriteSummary(result);
					note = split.summary || t('已按照你的要求完成修改，请查看。', 'Edits applied as requested.');
					result = split.body || result;
				}
				if (!result) throw new Error(t('AI 没有返回内容', 'AI returned no content'));
				saveSpaceSession(result);
				if (action === 'polish' || action === 'rewrite') {
					// Prefer the frozen selection snapshot so a wider live range cannot leak in.
					const original = requestText || view.state.sliceDoc(range.from, range.to);
					const preview = buildAiReviewPreview(original, result);
					view.dispatch({
						changes: { from: range.from, to: range.to, insert: preview.text },
						annotations: Transaction.userEvent.of('input'),
					});
					expectedDocument = view.state.doc;
					review = {
						undoFrom: range.from,
						undoTo: range.from + preview.text.length,
						original,
						generated: result,
					};
					// Diff preview replaces the soft selection hold.
					clearSelectionHold(view);
					showAiReview(
						view,
						preview.segments.map((segment) => ({
							from: range.from + segment.from,
							to: range.from + segment.to,
							kind: segment.kind,
						})),
					);
					resultNode.innerHTML = `<div class="ai-review-note">${html(note || t('已按照你的要求完成修改，请查看。', 'Edits applied as requested.'))}</div>`;
				} else {
					showResult(result);
				}
				setStage('done');
			} catch (error) {
				streamRender?.cancel();
				if (!isCurrentRequest()) return;
				resultNode.innerHTML = `<div class="ai-error"><span>${t('生成失败', 'Generation failed.')}</span>${buttonMarkup({ label: t('重试', 'Retry'), icon: 'rotate-ccw', attributes: { 'data-ai-retry': true } })}</div>`;
				setStage('done');
				editButton.hidden = false;
				paintIcons(resultNode);
				resultNode.querySelector('[data-ai-retry]')?.addEventListener('click', () => void generate());
				onError(new Error(errorMessage(error, 'ai')));
			}
		};

		panel.querySelector('[data-ai-form] .ai-send')?.addEventListener('click', () => void generate());
		form.addEventListener('mousedown', (event) => {
			if (event.target === input) return;
			// Clicking the instruction row chrome should keep the textarea focused for typing.
			if ((event.target as HTMLElement | null)?.closest('button')) return;
			event.preventDefault();
			input.focus({ preventScroll: true });
		});
		const autosize = () => {
			input.style.height = 'auto';
			input.style.height = Math.min(input.scrollHeight, 132) + 'px';
		};
		input.addEventListener('input', autosize);
		autosize();
		input.addEventListener('keydown', (event) => {
			event.stopPropagation();
			if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) {
				event.preventDefault();
				void generate();
			}
		});
		input.addEventListener('keyup', (event) => event.stopPropagation());
		input.addEventListener('keypress', (event) => event.stopPropagation());
		editButton.addEventListener('click', () => {
			discardReview();
			result = '';
			streamText = '';
			hideInstruction = false;
			setStage('input');
			input.focus();
		});
		mainButton.addEventListener('click', () => {
			if (stage === 'busy') {
				controller?.abort();
				// Auto-start polish/summarize hide the instruction row; reveal it after stop.
				hideInstruction = false;
				result = '';
				streamText = '';
				setStage('input');
				input.focus();
				return;
			}
			if (stage !== 'done') return;
			if (!result || !documentIsCurrent()) return;
			if (review) {
				// Accept: keep only the generated text (drop deleted spans from the preview).
				const acceptedText = review.generated;
				view.dispatch({
					changes: { from: review.undoFrom, to: review.undoTo, insert: acceptedText },
					annotations: Transaction.userEvent.of('input'),
				});
				clearAiReview(view);
				spaceChange = {
					from: review.undoFrom,
					to: review.undoFrom + acceptedText.length,
					original: review.original,
					generated: acceptedText,
					status: 'active',
					updatedAt: new Date().toISOString(),
				};
				updateSpaceChange(spaceChange);
				review = null;
				close();
				return;
			}
			let value = result;
			let title: string | null = null;
			if (action === 'generate') {
				const split = splitAiTitle(result);
				if (split) {
					title = split.title;
					value = split.body;
				}
			}
			const insertAt = action === 'summarize' ? range.to : range.from;
			const replaceTo = action === 'summarize' || action === 'generate' ? insertAt : range.to;
			const prefix = action === 'summarize' && insertAt > 0 ? '\n\n' : '';
			const inserted = `${prefix}${value}`;
			view.dispatch({
				changes: { from: insertAt, to: replaceTo, insert: inserted },
				selection: { anchor: insertAt + inserted.length },
				annotations: Transaction.userEvent.of('input'),
				scrollIntoView: true,
			});
			markNewContent(view, insertAt, insertAt + inserted.length);
			updateSpaceChange({
				from: insertAt,
				to: insertAt + inserted.length,
				original: view.state.sliceDoc(insertAt, insertAt),
				generated: inserted,
				status: 'active',
				updatedAt: new Date().toISOString(),
			});
			if (title) options.onTitleChange?.(title);
			close();
		});
		const insertGeneratedBelow = () => {
			if (stage !== 'done') return;
			if (!documentIsCurrent()) return;
			const generated = (review?.generated ?? result).trimEnd();
			if (!generated) return;
			if (review) {
				// Restore the original selection, then append the AI result under it.
				clearAiReview(view);
				const original = review.original;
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
				updateSpaceChange({
					from: insertedFrom,
					to: insertedFrom + generated.length,
					original: '',
					generated,
					status: 'active',
					updatedAt: new Date().toISOString(),
				});
				review = null;
				close();
				return;
			}
			// Fallback for non-review actions that expose the same control.
			const insertAt = range.to;
			const prefix =
				insertAt > 0 && !view.state.sliceDoc(Math.max(0, insertAt - 2), insertAt).endsWith('\n\n')
					? view.state.sliceDoc(Math.max(0, insertAt - 1), insertAt) === '\n'
						? '\n'
						: '\n\n'
					: '';
			const inserted = `${prefix}${generated}`;
			view.dispatch({
				changes: { from: insertAt, to: insertAt, insert: inserted },
				selection: { anchor: insertAt + inserted.length },
				annotations: Transaction.userEvent.of('input'),
				scrollIntoView: true,
			});
			markNewContent(view, insertAt, insertAt + inserted.length);
			close();
		};
		insertBelowButton.addEventListener('click', insertGeneratedBelow);
		revertButton.addEventListener('click', () => {
			if (!review) return;
			if (!documentIsCurrent()) return;
			clearAiReview(view);
			view.dispatch({
				changes: { from: review.undoFrom, to: review.undoTo, insert: review.original },
				annotations: Transaction.userEvent.of('input'),
			});
			expectedDocument = view.state.doc;
			spaceChange = spaceSession?.latestChange
				? { ...spaceSession.latestChange, status: 'reverted', updatedAt: new Date().toISOString() }
				: null;
			updateSpaceChange(spaceChange);
			resultNode.innerHTML = `<div class="ai-review-note">${t('更改已撤销', 'Change reverted')}</div>`;
			review = null;
			revertButton.hidden = true;
			mainButton.disabled = true;
		});
		openChatButton.addEventListener('click', async () => {
			if (!spaceSession || !options.noteId) return;
			try {
				await spaceSave;
				host
					.closest<HTMLElement>('.note-editor')
					?.dispatchEvent(
						new CustomEvent('r2:open-ai-chat', { detail: { noteId: options.noteId, conversationId: spaceSession.id } }),
					);
				close();
			} catch (error) {
				onError(error);
			}
		});

		panel.querySelector('[data-ai-close]')?.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			// Close discards the review; it never inserts AI output.
			close();
		});
		panel.addEventListener('keydown', (event) => {
			if (event.key === 'Escape') {
				event.stopPropagation();
				// close() already discards any review preview; do not accept/insert.
				close();
			}
		});
		if (hideInstruction) form.hidden = true;
		const focusInstruction = () => {
			if (hideInstruction) return;
			input.focus({ preventScroll: true });
			// Some browsers move caret back to CodeMirror after the mouseup that opened the panel.
			window.setTimeout(() => {
				if (panel?.isConnected && document.activeElement !== input) input.focus({ preventScroll: true });
			}, 0);
		};
		focusInstruction();
		const shouldAutoStart =
			panelOptions.autoStart ||
			(action === 'generate' && Boolean(requestText)) ||
			(action !== 'generate' && Boolean(presetInstruction) && action !== 'rewrite');
		if (shouldAutoStart) void generate();
		placePanel();
		syncEmptyPrompt();
	};
	const showToolbar = () => {
		if (!host.isConnected) return removeToolbar();
		// While the AI panel is open, keep the soft selection hold and skip the floating menu.
		if (panel) return removeToolbar();
		const range = view.state.selection.main;
		if (range.empty || !view.hasFocus) {
			trackedSelection = null;
			if (!panel) clearSelectionHold(view);
			return removeToolbar();
		}
		// Snapshot the document slice for the current CodeMirror selection only.
		trackedSelection = {
			from: range.from,
			to: range.to,
			text: view.state.sliceDoc(range.from, range.to),
		};
		// Inline format spans cannot cross a newline. Sample the touched lines
		// once instead of materializing/scanning the entire note for every button.
		const formatFrom = view.state.doc.lineAt(range.from).from;
		const formatTo = view.state.doc.lineAt(range.to).to;
		const formatText = view.state.sliceDoc(formatFrom, formatTo);
		const markerCoverage = (marker: string) =>
			markdownMarkerCoverage(formatText, range.from - formatFrom, range.to - formatFrom, marker);
		holdSelectionHighlight(view, range.from, range.to);
		const coords = view.coordsAtPos(range.from);
		// Reuse an existing menu when possible so mobile bottom bar does not flash.
		const existing = toolbar;
		if (existing) {
			existing.querySelectorAll<HTMLButtonElement>('[data-format]').forEach((button) => {
				const marker = button.dataset.marker ?? '**';
				const active = markerCoverage(marker) === 'full';
				button.classList.toggle('active', active);
				button.setAttribute('aria-pressed', String(active));
			});
			if (coords && !window.matchMedia(COMPACT_MOBILE_VIEWPORT_QUERY).matches) {
				existing.style.left = `${Math.max(8, Math.min(coords.left, innerWidth - 340))}px`;
				existing.style.top = `${Math.max(8, coords.top - 48)}px`;
			}
			return;
		}
		toolbar = document.createElement('div');
		toolbar.className = 'ai-selection-menu';
		const formatButtons = FORMAT_BUTTONS.map((button) =>
			controlButtonMarkup({
				content: iconMarkup(button.icon),
				title: t(button.zh, button.en),
				label: t(button.zh, button.en),
				attributes: { 'data-format': button.id, 'data-marker': button.marker, 'aria-pressed': false },
			}),
		).join('');
		toolbar.innerHTML = `
			${formatButtons}
			<span class="ai-menu-divider"></span>
			<span class="ai-menu-badge"><i data-lucide="sparkles"></i></span>
			${controlButtonMarkup({ content: t('总结', 'Summarize'), attributes: { 'data-action': 'summarize' } })}
			${controlButtonMarkup({ content: t('润色', 'Polish'), attributes: { 'data-action': 'polish', 'aria-haspopup': 'menu', 'aria-expanded': false } })}
			${controlButtonMarkup({ content: t('修改', 'Edit'), attributes: { 'data-action': 'rewrite' } })}`;
		if (coords) {
			toolbar.style.left = `${Math.max(8, Math.min(coords.left, innerWidth - 340))}px`;
			toolbar.style.top = `${Math.max(8, coords.top - 48)}px`;
		}
		document.body.append(toolbar);
		paintIcons(toolbar);
		// Highlight a format button only when the whole selection is already wrapped;
		// partial coverage stays neutral and pressing it wraps everything together.
		toolbar.querySelectorAll<HTMLButtonElement>('[data-format]').forEach((button) => {
			const marker = button.dataset.marker ?? '**';
			const active = markerCoverage(marker) === 'full';
			button.classList.toggle('active', active);
			button.setAttribute('aria-pressed', String(active));
			button.addEventListener('mousedown', (event) => {
				event.preventDefault();
				removeToolbar();
				toggleMarkdownWrap(view, marker);
				view.focus();
			});
		});
		toolbar.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((button) =>
			button.addEventListener('mousedown', (event) => {
				event.preventDefault();
				event.stopPropagation();
				if (!trackedSelection) return;
				const action = button.dataset.action as AiAction;
				if (action === 'summarize') {
					removePolishMenu();
					openChatAction(zh ? SUMMARIZE_INSTRUCTION_ZH : SUMMARIZE_INSTRUCTION_EN, 'ask');
					return;
				}
				if (action === 'polish') {
					removePolishMenu();
					const expanded = button.getAttribute('aria-expanded') === 'true';
					const menuHost = toolbar;
					if (!menuHost) return;
					menuHost
						.querySelectorAll<HTMLButtonElement>('[data-action="polish"]')
						.forEach((item) => item.setAttribute('aria-expanded', 'false'));
					if (expanded) return;
					button.setAttribute('aria-expanded', 'true');
					const menu = document.createElement('div');
					polishMenuBindings = new AbortController();
					const menuSignal = polishMenuBindings.signal;
					menu.className = 'ai-polish-menu';
					menu.setAttribute('role', 'menu');
					const rect = button.getBoundingClientRect();
					menu.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - 140))}px`;
					menu.style.top = `${Math.min(innerHeight - 140, rect.bottom + 6)}px`;
					menu.innerHTML = [
						controlButtonMarkup({
							content: t('正式', 'Formal'),
							attributes: { role: 'menuitem', 'data-polish': 'formal' },
						}),
						controlButtonMarkup({
							content: t('简洁', 'Concise'),
							attributes: { role: 'menuitem', 'data-polish': 'concise' },
						}),
						controlButtonMarkup({
							content: t('风趣', 'Witty'),
							attributes: { role: 'menuitem', 'data-polish': 'witty' },
						}),
					].join('');
					document.body.append(menu);
					const selection = trackedSelection;
					menu.querySelectorAll<HTMLButtonElement>('[data-polish]').forEach((item) => {
						item.addEventListener('mousedown', (menuEvent) => {
							menuEvent.preventDefault();
							menuEvent.stopPropagation();
							const style = item.dataset.polish as PolishStyle;
							const prompt = POLISH_INSTRUCTIONS[style][zh ? 'zh' : 'en'];
							removePolishMenu();
							if (!selection) return;
							openChatAction(prompt);
						});
					});
					const onDocDown = (docEvent: Event) => {
						if (menu.contains(docEvent.target as Node) || button.contains(docEvent.target as Node)) return;
						removePolishMenu();
						button.setAttribute('aria-expanded', 'false');
						document.removeEventListener('mousedown', onDocDown, true);
					};
					document.addEventListener('mousedown', onDocDown, { capture: true, signal: menuSignal });
					return;
				}
				if (action === 'rewrite') {
					removePolishMenu();
					openChatAction();
				}
			}),
		);
	};

	const scheduleToolbar = () => {
		if (toolbarFrame) cancelAnimationFrame(toolbarFrame);
		toolbarFrame = requestAnimationFrame(() => {
			toolbarFrame = 0;
			showToolbar();
		});
	};
	view.dom.addEventListener('mouseup', scheduleToolbar);
	view.dom.addEventListener('touchend', scheduleToolbar, { passive: true });
	view.dom.addEventListener('keyup', scheduleToolbar);
	// Keep the menu in sync with selection changes (mobile soft keyboard / caret moves).
	const selectionPoll = view.dom.ownerDocument;
	const onSelectionChange = () => {
		if (!host.isConnected) return;
		if (panel) return removeToolbar();
		const range = view.state.selection.main;
		if (range.empty || !view.hasFocus) removeToolbar();
		else scheduleToolbar();
	};
	selectionPoll.addEventListener('selectionchange', onSelectionChange);
	const onEditorBlur = () => {
		window.clearTimeout(blurTimer);
		blurTimer = window.setTimeout(() => {
			blurTimer = 0;
			if (panel) return removeToolbar();
			if (!view.hasFocus && !toolbar?.matches(':hover') && !toolbar?.contains(document.activeElement)) removeToolbar();
		}, 120);
	};
	view.dom.addEventListener('blur', onEditorBlur);
	window.addEventListener('scroll', removeToolbar, { capture: true, passive: true });

	// Empty-document prompt: placeholder text plus a space shortcut that opens the AI panel.
	const emptyPrompt = createButtonElement({ className: 'ai-empty-prompt' });
	emptyPrompt.innerHTML = `${iconMarkup('sparkles')}<span>${t('开始创作', 'Start writing')}</span><span class="ai-empty-shortcut">${t('，或按空格键唤起 AI 输入框', ', or press Space to ask AI')}</span>`;
	host.append(emptyPrompt);
	paintIcons(emptyPrompt);
	syncEmptyPrompt = () => emptyPrompt.classList.toggle('visible', view.state.doc.length === 0 && !panel);
	syncEmptyPrompt();
	// doc changes (AI insert, select-all + delete) do not fire DOM 'input'; the caller wires this sync into the editor's onChange.
	view.dom.addEventListener('input', syncEmptyPrompt);
	emptyPrompt.addEventListener('click', () => openPanel('generate', '', { from: 0, to: 0 }));
	/** Cursor is on a blank line (empty doc or a newly opened empty line). */
	const isBlankLineAtCursor = (): boolean => {
		const selection = view.state.selection.main;
		if (!selection.empty) return false;
		const line = view.state.doc.lineAt(selection.head);
		return line.text.trim().length === 0;
	};
	view.dom.addEventListener('keydown', (event) => {
		if (event.key !== ' ' || panel) return;
		if (event.ctrlKey || event.metaKey || event.altKey) return;
		if (!isBlankLineAtCursor()) return;
		event.preventDefault();
		const head = view.state.selection.main.head;
		// Context for blank-line generate is the full note; the space itself is not inserted.
		openPanel('generate', '', { from: head, to: head });
	});
	const mobileBindings = new AbortController();
	const mobileTools = host
		.closest<HTMLElement>('.note-editor')
		?.querySelector<HTMLElement>('[data-mobile-editor-tools]');
	mobileTools?.querySelectorAll<HTMLButtonElement>('[data-mobile-format]').forEach((button) => {
		button.addEventListener(
			'pointerdown',
			(event) => {
				event.preventDefault();
				toggleMarkdownWrap(view, button.dataset.marker ?? '**');
				view.focus();
			},
			{ signal: mobileBindings.signal },
		);
	});
	mobileTools?.querySelectorAll<HTMLButtonElement>('[data-mobile-ai-action]').forEach((button) => {
		button.addEventListener(
			'pointerdown',
			(event) => {
				event.preventDefault();
				const range = view.state.selection.main;
				if (range.empty) {
					onError(new Error(t('请先选择要处理的内容', 'Select text first')));
					view.focus();
					return;
				}
				const action = button.dataset.mobileAiAction as 'summarize' | 'polish' | 'rewrite';
				if (action === 'summarize') {
					openChatAction(zh ? SUMMARIZE_INSTRUCTION_ZH : SUMMARIZE_INSTRUCTION_EN, 'ask');
				} else if (action === 'polish') {
					openChatAction(POLISH_INSTRUCTIONS.formal[zh ? 'zh' : 'en']);
				} else {
					openChatAction();
				}
			},
			{ signal: mobileBindings.signal },
		);
	});
	let unbindChat = () => {};
	const chatTrigger = editorRoot?.querySelector<HTMLButtonElement>('[data-note-ai-chat]');
	if (chatTrigger) chatTrigger.disabled = true;
	chatReady = import('./noteChat')
		.then(({ bindNoteContextChat }) => {
			if (destroyed) return;
			unbindChat = bindNoteContextChat(view, host, locale, options);
			if (chatTrigger?.isConnected) chatTrigger.disabled = false;
		})
		.catch(onError);
	let unregisterDisconnect = () => {};
	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		unregisterDisconnect();
		// Prefer the panel's own close path so a pending polish/rewrite review is discarded.
		if (closeActivePanel) closeActivePanel();
		else {
			clearAiReview(view);
			clearSelectionHold(view);
			removePanel();
		}
		mobileBindings.abort();
		unbindChat();
		selectionPoll.removeEventListener('selectionchange', onSelectionChange);
		view.dom.removeEventListener('mouseup', scheduleToolbar);
		view.dom.removeEventListener('touchend', scheduleToolbar);
		view.dom.removeEventListener('keyup', scheduleToolbar);
		view.dom.removeEventListener('input', syncEmptyPrompt);
		view.dom.removeEventListener('blur', onEditorBlur);
		if (toolbarFrame) cancelAnimationFrame(toolbarFrame);
		window.clearTimeout(blurTimer);
		toolbarFrame = 0;
		blurTimer = 0;
		removeToolbar();
		emptyPrompt.remove();
		window.removeEventListener('scroll', removeToolbar, true);
	};
	// When the note editor host is torn down (sidebar repaint / note switch), drop floating AI UI.
	unregisterDisconnect = onDisconnect(host, destroy);

	return {
		// Callers must use this for empty-prompt refresh — never the destroy path.
		syncEmptyPrompt: () => {
			if (!destroyed) syncEmptyPrompt();
		},
		destroy,
	};
}
