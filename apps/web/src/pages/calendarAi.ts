import { CalendarPlanError, calendarErrorMessage } from '../i18n/calendarErrors';
import { dateFormatter } from '../i18n/format';
import type { CalendarEvent, CalendarSummary } from '@r2-webdav/shared-types';
import '../styles/ai.css';
import { aiModelForAction, api, MAX_AI_CONTEXT_CHARACTERS } from '../api/client';
import { locale } from '../i18n';
import { errorMessage, html, refreshIcons, toast } from '../shell';
import { mountBottomSheet, type BottomSheetHandle } from '../ui/bottomSheet';
import { buttonMarkup, controlButtonMarkup, iconButtonMarkup, spinnerMarkup, textareaMarkup } from '../ui/markup';

export type CalendarAiOperation =
	| { action: 'create'; event: CalendarEvent }
	| { action: 'update'; uid: string; before: CalendarEvent; event: CalendarEvent }
	| { action: 'delete'; uid: string; event: CalendarEvent };

export interface CalendarAiPlan {
	summary: string;
	operations: CalendarAiOperation[];
}

const mutableFields = ['title', 'start', 'end', 'allDay', 'location', 'description'] as const;
let activeCalendarAiClose: (() => void) | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonObjectFromAnswer(answer: string): Record<string, unknown> {
	const unfenced = answer
		.trim()
		.replace(/^```(?:json)?\s*/i, '')
		.replace(/\s*```$/, '');
	const start = unfenced.indexOf('{');
	const end = unfenced.lastIndexOf('}');
	if (start < 0 || end <= start) throw new CalendarPlanError('invalid', 'The model did not return a calendar plan.');
	let value: unknown;
	try {
		value = JSON.parse(unfenced.slice(start, end + 1));
	} catch {
		throw new CalendarPlanError('invalid', 'Invalid calendar JSON.');
	}
	if (!isRecord(value)) throw new CalendarPlanError('invalid', 'The calendar plan is not a JSON object.');
	return value;
}

function normalizedDate(value: unknown, field: string): string {
	if (
		typeof value !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
		!Number.isFinite(Date.parse(value))
	)
		throw new CalendarPlanError('date', `${field} must be a valid date.`);
	return new Date(value).toISOString();
}

function validateRange(event: Pick<CalendarEvent, 'start' | 'end'>): void {
	if (Date.parse(event.end) <= Date.parse(event.start))
		throw new CalendarPlanError('range', 'Every event must end after it starts.');
}

function optionalEventText(value: unknown, field: 'location' | 'description', maxLength: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new CalendarPlanError('invalid', `${field} must be text.`);
	const normalized = value.trim();
	if (normalized.length > maxLength)
		throw new CalendarPlanError('details', `${field} cannot exceed ${maxLength} characters.`);
	return normalized || undefined;
}

function createEvent(value: unknown, calendarId: string): CalendarEvent {
	if (!isRecord(value)) throw new CalendarPlanError('invalid', 'A create operation requires an event.');
	if ('allDay' in value && typeof value.allDay !== 'boolean')
		throw new CalendarPlanError('invalid', 'allDay must be true or false.');
	const title = typeof value.title === 'string' ? value.title.trim() : '';
	if (!title || title.length > 200) throw new CalendarPlanError('title', 'Every new event needs a valid title.');
	const event: CalendarEvent = {
		uid: crypto.randomUUID(),
		title,
		start: normalizedDate(value.start, 'start'),
		end: normalizedDate(value.end, 'end'),
		allDay: value.allDay === true,
		calendarId,
		kind: 'event',
		calendarSystem: 'solar',
		location: optionalEventText(value.location, 'location', 500),
		description: optionalEventText(value.description, 'description', 20_000),
	};
	validateRange(event);
	return event;
}

function updateEvent(value: unknown, existing: CalendarEvent): CalendarEvent {
	if (!isRecord(value)) throw new CalendarPlanError('invalid', 'An update operation requires changes.');
	if (!Object.keys(value).length || Object.keys(value).some((key) => !mutableFields.some((field) => field === key)))
		throw new CalendarPlanError('unsupported', 'Unsupported or empty event changes.');
	const seriesStart = existing.seriesStart ?? existing.start;
	const occurrenceDuration = Math.max(1, Date.parse(existing.end) - Date.parse(existing.start));
	const event: CalendarEvent = {
		...existing,
		start: seriesStart,
		end: existing.seriesStart ? new Date(Date.parse(seriesStart) + occurrenceDuration).toISOString() : existing.end,
	};
	for (const field of mutableFields) {
		if (!(field in value)) continue;
		if (field === 'start' || field === 'end') event[field] = normalizedDate(value[field], field);
		else if (field === 'allDay') {
			if (typeof value[field] !== 'boolean') throw new CalendarPlanError('invalid', 'allDay must be true or false.');
			event[field] = value[field];
		} else if (field === 'title') {
			if (typeof value[field] !== 'string' || !value[field].trim())
				throw new CalendarPlanError('title', 'An event title cannot be empty.');
			const title = value[field].trim();
			if (title.length > 200) throw new CalendarPlanError('title', 'An event title cannot exceed 200 characters.');
			event[field] = title;
		} else {
			event[field] = optionalEventText(value[field], field, field === 'location' ? 500 : 20_000);
		}
	}
	validateRange(event);
	return event;
}

/** Parse and validate an untrusted model response before any calendar mutation is allowed. */
export function parseCalendarAiPlan(
	answer: string,
	existingEvents: CalendarEvent[],
	calendarId: string,
): CalendarAiPlan {
	const value = jsonObjectFromAnswer(answer);
	if (!Array.isArray(value.operations))
		throw new CalendarPlanError('invalid', 'The model response has no operations list.');
	if (value.operations.length > 20)
		throw new CalendarPlanError('limit', 'A plan can change at most 20 events at once.');
	const existingByUid = new Map<string, CalendarEvent>();
	const ambiguousUids = new Set<string>();
	for (const event of existingEvents) {
		if (event.calendarId !== calendarId) continue;
		const current = existingByUid.get(event.uid);
		if (!current) existingByUid.set(event.uid, event);
		else if ((current.resourceName ?? `uid:${current.uid}`) !== (event.resourceName ?? `uid:${event.uid}`))
			ambiguousUids.add(event.uid);
	}
	const touched = new Set<string>();
	const operations: CalendarAiOperation[] = value.operations.map((candidate) => {
		if (!isRecord(candidate) || typeof candidate.action !== 'string')
			throw new CalendarPlanError('invalid', 'Invalid calendar operation.');
		if (candidate.action === 'create') return { action: 'create', event: createEvent(candidate.event, calendarId) };
		const uid = typeof candidate.uid === 'string' ? candidate.uid : '';
		if (ambiguousUids.has(uid))
			throw new CalendarPlanError('ambiguous', 'An event UID is ambiguous across multiple calendar resources.');
		const existing = existingByUid.get(uid);
		if (!uid || !existing)
			throw new CalendarPlanError('unknown', 'An update or delete referenced an event that is not in the calendar.');
		if (touched.has(uid))
			throw new CalendarPlanError('duplicate', 'A plan cannot update or delete the same event twice.');
		touched.add(uid);
		if (candidate.action === 'delete') return { action: 'delete', uid, event: existing };
		if (candidate.action === 'update') {
			return { action: 'update', uid, before: existing, event: updateEvent(candidate.changes, existing) };
		}
		throw new CalendarPlanError('unsupported', 'The model proposed an unsupported calendar action.');
	});
	return {
		summary: typeof value.summary === 'string' ? value.summary.trim().slice(0, 1000) : '',
		operations,
	};
}

export function calendarAiSnapshot(events: CalendarEvent[], calendar: CalendarSummary) {
	const included = new Set<string>();
	const now = Date.now();
	const header = [
		`Current time: ${new Date(now).toISOString()}`,
		`Time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
		`Calendar: ${calendar.displayName.slice(0, 512)} (${calendar.id.slice(0, 512)})`,
		'Coverage: cached events only, up to 120 nearest to current time. Missing events do not imply availability.',
		'Existing events JSON:',
	].join('\n');
	let rows = '[';
	for (const event of events
		.filter((event) => event.calendarId === calendar.id && event.uid.length <= 512)
		.sort((left, right) => Math.abs(Date.parse(left.start) - now) - Math.abs(Date.parse(right.start) - now))
		.slice(0, 120)) {
		const encoded = JSON.stringify({
			uid: event.uid,
			recurrence: event.recurrence,
			seriesStart: event.seriesStart,
			title: event.title.slice(0, 1_000),
			start: event.start.slice(0, 64),
			end: event.end.slice(0, 64),
			allDay: event.allDay,
			location: (event.location ?? '').slice(0, 1_000),
			description: (event.description ?? '').slice(0, 4_000),
			kind: event.kind ?? 'event',
		});
		const separator = rows.length === 1 ? '' : ',';
		if (header.length + 1 + rows.length + separator.length + encoded.length + 1 > MAX_AI_CONTEXT_CHARACTERS) break;
		rows += separator + encoded;
		included.add(event.uid);
	}
	// Preserve every resource sharing a UID so validation still rejects ambiguous targets.
	return {
		context: `${header}\n${rows}]`,
		events: events.filter((event) => event.calendarId === calendar.id && included.has(event.uid)),
	};
}

export function calendarAiContext(events: CalendarEvent[], calendar: CalendarSummary): string {
	return calendarAiSnapshot(events, calendar).context;
}

function eventDetails(event: CalendarEvent): string {
	const zh = locale === 'zh';
	const format = dateFormatter({
		dateStyle: 'medium',
		timeStyle: event.allDay ? undefined : 'short',
	});
	const end = new Date(Date.parse(event.end) - (event.allDay ? 1 : 0));
	const span = format.formatRange(new Date(event.start), end);
	return [event.allDay ? (zh ? '全天' : 'All day') : '', span, event.location, event.description]
		.filter(Boolean)
		.join(' · ');
}

function operationMarkup(operation: CalendarAiOperation): string {
	const copy =
		operation.action === 'create'
			? locale === 'zh'
				? '新建'
				: 'Create'
			: operation.action === 'update'
				? locale === 'zh'
					? '修改'
					: 'Update'
				: locale === 'zh'
					? '删除'
					: 'Delete';
	const event = operation.event;
	const before =
		operation.action === 'update'
			? `<small>${locale === 'zh' ? '原日程' : 'Before'} · ${html(operation.before.title)} · ${html(eventDetails(operation.before))}</small>`
			: '';
	const series =
		operation.action !== 'create' && (event.seriesStart || event.recurrence === 'yearly')
			? `<small class="calendar-series-warning">${locale === 'zh' ? '将影响整个重复系列' : 'Affects the entire series'}</small>`
			: '';
	return `<article class="calendar-ai-operation calendar-ai-operation--${operation.action}"><span class="calendar-ai-op-icon"><i data-lucide="${operation.action === 'create' ? 'plus' : operation.action === 'update' ? 'pencil' : 'trash-2'}"></i></span><div><span class="calendar-ai-op-kind">${copy}</span><strong>${html(event.title)}</strong>${before}<small>${operation.action === 'update' ? (locale === 'zh' ? '修改后 · ' : 'After · ') : ''}${html(eventDetails(event))}</small>${series}</div></article>`;
}

async function applyPlan(
	calendar: CalendarSummary,
	plan: CalendarAiPlan,
): Promise<{ applied: number; failed: number }> {
	let applied = 0;
	let failed = 0;
	for (const operation of plan.operations) {
		try {
			if (operation.action === 'delete')
				await api.deleteEvent(
					calendar.id,
					operation.uid,
					operation.event.etag,
					(operation.event as CalendarEvent & { resourceName?: string }).resourceName,
				);
			else await api.putEvent(calendar.id, operation.event);
			applied += 1;
		} catch {
			failed += 1;
		}
	}
	return { applied, failed };
}

export async function openCalendarAi(
	calendar: CalendarSummary,
	events: CalendarEvent[],
	onApplied: () => Promise<void>,
): Promise<void> {
	const zh = locale === 'zh';
	const root = document.querySelector<HTMLElement>('.calendar-app');
	if (!root) return;
	if (activeCalendarAiClose) {
		activeCalendarAiClose();
		return;
	}
	const panel = document.createElement('aside');
	panel.className = 'calendar-ai-panel note-ai-chat-panel workspace-rail workspace-rail-right';
	panel.setAttribute('aria-labelledby', 'calendar-ai-title');
	const suggestions = (
		zh
			? ['整理本周日程', '找出时间冲突', '安排两个专注时段']
			: ['Tidy this week', 'Find time conflicts', 'Schedule two focus blocks']
	)
		.map((item) => controlButtonMarkup({ content: html(item), attributes: { 'data-ai-suggestion': item } }))
		.join('');
	panel.innerHTML = `<div class="calendar-ai-shell">
		<header class="calendar-ai-head note-ai-chat-head workspace-rail-head"><span class="calendar-ai-mark"><i data-lucide="sparkles"></i></span><div><h2 id="calendar-ai-title">${zh ? 'AI 日程助手' : 'AI schedule assistant'}</h2><p>${zh ? '描述想做的调整，确认后才会写入日历。' : 'Describe a change. Nothing is saved until you confirm.'}</p></div>${iconButtonMarkup({ icon: 'x', label: zh ? '关闭' : 'Close', attributes: { 'data-ai-close': true } })}</header>
		<div class="calendar-ai-body"><label for="calendar-ai-prompt">${zh ? '你想怎样调整日程？' : 'How should your schedule change?'}</label>${textareaMarkup({ className: 'input', attributes: { id: 'calendar-ai-prompt', rows: 4, placeholder: zh ? '例如：把明天下午的项目评审延后到 4 点，并在周五上午 10 点增加一小时复盘。' : 'For example: Move tomorrow’s project review to 4 PM and add a one-hour retrospective Friday at 10 AM.' } })}
		<div class="calendar-ai-suggestions">${suggestions}</div>
		<div class="calendar-ai-result" id="calendar-ai-result" aria-live="polite" data-bottom-sheet-scroll><div class="calendar-ai-empty"><i data-lucide="wand-sparkles"></i><p>${zh ? 'AI 生成的修改会在这里逐项预览。' : 'Proposed changes will appear here for review.'}</p></div></div></div>
		<footer class="calendar-ai-actions"><span><i data-lucide="shield-check"></i>${zh ? '使用现有 CalDAV 数据，不会自动执行' : 'Uses existing CalDAV data · never auto-applies'}</span>${buttonMarkup({ label: zh ? '生成预览' : 'Generate preview', attributes: { 'data-ai-generate': true } })}${buttonMarkup({ label: zh ? '确认并应用' : 'Confirm and apply', tone: 'primary', attributes: { 'data-ai-apply': true, disabled: true } })}</footer>
	</div>`;
	root.append(panel);
	root.classList.add('calendar-ai-sidebar-open');
	let sheet: BottomSheetHandle | null = null;
	let controller: AbortController | null = null;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		controller?.abort();
		controller = null;
		sheet?.destroy();
		sheet = null;
		root.classList.remove('calendar-ai-sidebar-open');
		panel.classList.add('is-closing');
		const remove = () => panel.remove();
		panel.addEventListener('animationend', remove, { once: true });
		window.setTimeout(remove, 240);
		if (activeCalendarAiClose === close) activeCalendarAiClose = null;
	};
	activeCalendarAiClose = close;
	sheet = mountBottomSheet(panel, close);
	refreshIcons(panel);
	const prompt = panel.querySelector<HTMLTextAreaElement>('#calendar-ai-prompt')!;
	const result = panel.querySelector<HTMLElement>('#calendar-ai-result')!;
	const generate = panel.querySelector<HTMLButtonElement>('[data-ai-generate]')!;
	const apply = panel.querySelector<HTMLButtonElement>('[data-ai-apply]')!;
	let plan: CalendarAiPlan | null = null;
	const resetPreview = () => {
		if (!plan && !controller) return;
		controller?.abort();
		controller = null;
		plan = null;
		apply.disabled = true;
		generate.disabled = false;
		result.textContent = zh ? '要求已更改，请重新生成预览。' : 'Request changed. Generate a new preview.';
	};
	prompt.addEventListener('input', resetPreview);
	panel.querySelector('[data-ai-close]')?.addEventListener('click', () => sheet?.requestClose());
	panel.querySelectorAll<HTMLButtonElement>('[data-ai-suggestion]').forEach((button) =>
		button.addEventListener('click', () => {
			resetPreview();
			prompt.value = button.dataset.aiSuggestion ?? '';
			prompt.focus();
		}),
	);
	generate.addEventListener('click', async () => {
		const request = prompt.value.trim();
		if (!request) {
			prompt.focus();
			return;
		}
		generate.disabled = true;
		apply.disabled = true;
		plan = null;
		result.innerHTML = `<div class="calendar-ai-loading" role="status">${spinnerMarkup}<p>${zh ? '正在理解日程与时间范围…' : 'Reading your schedule and time range…'}</p></div>`;
		const requestController = new AbortController();
		controller = requestController;
		try {
			let answer = '';
			const snapshot = calendarAiSnapshot(events, calendar);
			apply.textContent = zh ? '确认并应用' : 'Confirm and apply';
			await api.ai(
				{
					model: aiModelForAction('calendar'),
					action: 'calendar',
					text: request,
					context: snapshot.context,
				},
				(token) => (answer += token),
				requestController.signal,
			);
			if (controller !== requestController || closed) return;
			plan = parseCalendarAiPlan(answer, snapshot.events, calendar.id);
			result.innerHTML = `<div class="calendar-ai-summary"><i data-lucide="sparkles"></i><p>${html(plan.summary || (zh ? '日程修改计划已生成。' : 'Your calendar plan is ready.'))}</p></div>${plan.operations.length ? `<div class="calendar-ai-operations">${plan.operations.map(operationMarkup).join('')}</div>` : plan.summary ? '' : `<div class="calendar-ai-empty"><i data-lucide="message-circle-question"></i><p>${zh ? '没有可安全执行的修改，请补充更明确的时间或日程名称。' : 'There are no safe changes to apply. Add a clearer time or event name.'}</p></div>`}`;
			apply.disabled = plan.operations.length === 0;
			refreshIcons(panel);
		} catch (error) {
			if (requestController.signal.aborted) return;
			result.innerHTML = `<div class="calendar-ai-error"><i data-lucide="circle-alert"></i><div><strong>${zh ? '无法生成可靠的修改' : 'Could not create a reliable plan'}</strong><p>${html(calendarErrorMessage(error))}</p></div></div>`;
			refreshIcons(panel);
		} finally {
			if (controller === requestController) {
				controller = null;
				generate.disabled = false;
			}
		}
	});
	apply.addEventListener('click', async () => {
		if (!plan || plan.operations.length === 0) return;
		apply.disabled = true;
		generate.disabled = true;
		apply.textContent = zh ? '正在应用…' : 'Applying…';
		try {
			const confirmed = plan;
			plan = null;
			const outcome = await applyPlan(calendar, confirmed);
			try {
				await onApplied();
			} catch {
				toast(
					zh
						? `已应用 ${outcome.applied} 项，失败 ${outcome.failed} 项。未能刷新日历，请手动刷新。`
						: `Applied ${outcome.applied}. Failed: ${outcome.failed}. Refresh the calendar to see the latest changes.`,
				);
				close();
				return;
			}
			if (outcome.applied === 0) {
				toast(
					zh ? '日程修改全部失败，请刷新日历后重试。' : 'No changes were saved. Refresh the calendar and try again.',
				);
				apply.textContent = zh ? '应用失败' : 'Apply failed';
				return;
			}
			if (outcome.failed > 0) {
				toast(
					zh
						? `已应用 ${outcome.applied} 项，${outcome.failed} 项失败；日历已刷新`
						: `Applied ${outcome.applied}; ${outcome.failed} failed. The calendar was refreshed.`,
				);
				apply.textContent = zh ? '应用未完全成功' : 'Partially applied';
				return;
			}
			toast(
				outcome.applied === 1
					? zh
						? '已应用 1 项日程修改'
						: 'Applied 1 calendar change'
					: zh
						? `已应用 ${outcome.applied} 项日程修改`
						: `Applied ${outcome.applied} calendar changes`,
			);
			close();
		} catch (error) {
			toast(errorMessage(error));
			apply.textContent = zh ? '应用失败' : 'Apply failed';
		} finally {
			generate.disabled = false;
		}
	});
	prompt.focus();
}
