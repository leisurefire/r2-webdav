import { formatDate, formatNumber } from '../i18n/format';
import type { CalendarEvent, CalendarSummary } from '@r2-webdav/shared-types';
import { Lunar, Solar } from 'lunar-typescript';
import { api } from '../api/client';
import { confirmAction, errorMessage, refreshIcons, toast } from '../shell';
import { locale } from '../i18n';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { enhanceSelect } from '../ui/dropdown';
import {
	buttonMarkup,
	dialogActionsMarkup,
	formFieldMarkup,
	inputMarkup,
	optionMarkup,
	segmentControlMarkup,
	selectMarkup,
	textareaMarkup,
} from '../ui/markup';
import { setControlPressed } from '../ui/controls';
import {
	MAX_EVENT_DESCRIPTION_CHARACTERS,
	MAX_EVENT_LOCATION_CHARACTERS,
	MAX_EVENT_TITLE_CHARACTERS,
} from '../calendarValidation';
import { inputDate, lunarDatePreview } from './calendarDates';
import { normalizeAllDayRange } from './calendarLayout';

export async function eventDialog(
	calendar: CalendarSummary,
	existing?: CalendarEvent,
	defaultDate?: Date,
): Promise<'saved' | 'deleted' | null> {
	return new Promise((resolve) => {
		let inFlight = false;
		const start = existing ? new Date(existing.seriesStart ?? existing.start) : new Date(defaultDate ?? new Date());
		if (!existing) start.setHours(9, 0, 0, 0);
		const duration = existing ? Math.max(1, Date.parse(existing.end) - Date.parse(existing.start)) : 60 * 60_000;
		const existingAllDaySpan = existing?.allDay ? Math.max(1, Math.round(duration / 86_400_000)) : 1;
		const end = new Date(start.getTime() + duration);
		let kind: 'event' | 'birthday' = existing?.kind === 'birthday' ? 'birthday' : 'event';
		let calendarSystem: 'solar' | 'lunar' = existing?.calendarSystem === 'lunar' ? 'lunar' : 'solar';
		const initialLunar =
			existing?.lunarDate ??
			(() => {
				const lunar = Solar.fromYmd(start.getFullYear(), start.getMonth() + 1, start.getDate()).getLunar();
				return {
					year: lunar.getYear(),
					month: Math.abs(lunar.getMonth()),
					day: lunar.getDay(),
					leap: lunar.getMonth() < 0,
				};
			})();
		const copy =
			locale === 'zh'
				? {
						newEvent: '新建日程',
						editEvent: '编辑日程',
						event: '日程',
						birthday: '生日',
						title: '标题',
						solar: '公历',
						lunar: '农历',
						calendar: '日期类型',
						type: '类型',
						starts: '开始',
						ends: '结束',
						allDay: '全天',
						location: '地点',
						description: '备注',
						year: '年',
						month: '月',
						day: '日',
						leap: '闰月',
						repeat: '重复',
						yearly: '每年',
						delete: '删除',
						deleteConfirm: '删除这条日程？',
						invalidTitle: `标题须为 1 至 ${MAX_EVENT_TITLE_CHARACTERS} 个字符。`,
						longLocation: `地点最多可输入 ${MAX_EVENT_LOCATION_CHARACTERS} 个字符。`,
						longDescription: `备注最多可输入 ${formatNumber(MAX_EVENT_DESCRIPTION_CHARACTERS)} 个字符。`,
						cancel: '取消',
						save: '保存',
						invalidLunar: '所选农历日期不存在',
						datePreview: '对应日期',
					}
				: {
						newEvent: 'New event',
						editEvent: 'Edit event',
						event: 'Event',
						birthday: 'Birthday',
						title: 'Title',
						solar: 'Gregorian',
						lunar: 'Lunar',
						calendar: 'Calendar',
						type: 'Type',
						starts: 'Starts',
						ends: 'Ends',
						allDay: 'All day',
						location: 'Location',
						description: 'Notes',
						year: 'Year',
						month: 'Month',
						day: 'Day',
						leap: 'Leap month',
						repeat: 'Repeat',
						yearly: 'Every year',
						delete: 'Delete',
						deleteConfirm: 'Delete this event?',
						invalidTitle: `Enter a title with 1 to ${MAX_EVENT_TITLE_CHARACTERS} characters.`,
						longLocation: `Location cannot exceed ${MAX_EVENT_LOCATION_CHARACTERS} characters.`,
						longDescription: `Notes cannot exceed ${formatNumber(MAX_EVENT_DESCRIPTION_CHARACTERS)} characters.`,
						cancel: 'Cancel',
						save: 'Save',
						invalidLunar: 'The selected lunar date does not exist',
						datePreview: 'Converted date',
					};
		const monthNames =
			locale === 'zh'
				? ['正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月']
				: Array.from({ length: 12 }, (_, index) => `Month ${index + 1}`);
		const dayNames =
			locale === 'zh'
				? [
						'初一',
						'初二',
						'初三',
						'初四',
						'初五',
						'初六',
						'初七',
						'初八',
						'初九',
						'初十',
						'十一',
						'十二',
						'十三',
						'十四',
						'十五',
						'十六',
						'十七',
						'十八',
						'十九',
						'二十',
						'廿一',
						'廿二',
						'廿三',
						'廿四',
						'廿五',
						'廿六',
						'廿七',
						'廿八',
						'廿九',
						'三十',
					]
				: Array.from({ length: 30 }, (_, index) => `Day ${index + 1}`);
		const timeValue = (date: Date) =>
			`${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
		const dialog = createModalDialog('medium', 'event-dialog');
		dialog.setAttribute('aria-labelledby', 'event-dialog-title');
		const eventKindControl = segmentControlMarkup({
			label: copy.type,
			compact: true,
			items: [
				{ label: copy.event, active: kind === 'event', attributes: { 'data-event-kind': 'event' } },
				{ label: copy.birthday, active: kind === 'birthday', attributes: { 'data-event-kind': 'birthday' } },
			],
		});
		const calendarSystemControl = segmentControlMarkup({
			label: copy.calendar,
			compact: true,
			items: [
				{ label: copy.solar, active: calendarSystem === 'solar', attributes: { 'data-calendar-system': 'solar' } },
				{ label: copy.lunar, active: calendarSystem === 'lunar', attributes: { 'data-calendar-system': 'lunar' } },
			],
		});
		const solarTimeFields = [
			formFieldMarkup({
				label: copy.starts,
				controlId: 'event-start',
				control: inputMarkup({
					type: 'datetime-local',
					className: 'input',
					value: inputDate(start.toISOString()),
					attributes: { id: 'event-start', required: true },
				}),
			}),
			formFieldMarkup({
				label: copy.ends,
				controlId: 'event-end',
				className: 'event-end-field',
				control: inputMarkup({
					type: 'datetime-local',
					className: 'input',
					value: inputDate(end.toISOString()),
					attributes: { id: 'event-end', required: true },
				}),
			}),
		].join('');
		const lunarDateFields = [
			formFieldMarkup({
				label: copy.year,
				controlId: 'event-lunar-year',
				control: inputMarkup({
					type: 'number',
					className: 'input',
					value: initialLunar.year,
					attributes: { min: 1900, max: 2100, id: 'event-lunar-year', required: true },
				}),
			}),
			formFieldMarkup({
				label: copy.month,
				controlId: 'event-lunar-month',
				control: selectMarkup({
					className: 'input',
					attributes: { id: 'event-lunar-month' },
					options: monthNames
						.map((name, index) =>
							optionMarkup({ value: index + 1, label: name, selected: initialLunar.month === index + 1 }),
						)
						.join(''),
				}),
			}),
			formFieldMarkup({
				label: copy.day,
				controlId: 'event-lunar-day',
				control: selectMarkup({
					className: 'input',
					attributes: { id: 'event-lunar-day' },
					options: dayNames
						.map((name, index) =>
							optionMarkup({ value: index + 1, label: name, selected: initialLunar.day === index + 1 }),
						)
						.join(''),
				}),
			}),
		].join('');
		const lunarTimeFields = [
			formFieldMarkup({
				label: copy.starts,
				controlId: 'event-start-time',
				control: inputMarkup({
					type: 'time',
					className: 'input',
					value: timeValue(start),
					attributes: { id: 'event-start-time', required: true },
				}),
			}),
			formFieldMarkup({
				label: copy.ends,
				controlId: 'event-end-time',
				className: 'event-end-field',
				control: inputMarkup({
					type: 'time',
					className: 'input',
					value: timeValue(end),
					attributes: { id: 'event-end-time', required: true },
				}),
			}),
		].join('');
		dialog.innerHTML = `<form class="dialog-body" id="event-form"><h2 id="event-dialog-title">${existing ? copy.editEvent : copy.newEvent}</h2>
			<div class="event-dialog-options">
				${formFieldMarkup({ label: copy.type, control: eventKindControl })}
				${formFieldMarkup({ label: copy.calendar, control: calendarSystemControl })}
			</div>
			${formFieldMarkup({ label: copy.title, controlId: 'event-title', control: inputMarkup({ className: 'input', value: existing?.title ?? '', attributes: { id: 'event-title', maxlength: MAX_EVENT_TITLE_CHARACTERS, required: true } }) })}
			<div class="event-dialog-section" id="event-solar-fields"><div class="event-time-grid">${solarTimeFields}</div><div class="date-conversion-preview" id="event-solar-preview"><i data-lucide="moon-star"></i><span></span></div></div>
			<div class="event-dialog-section" id="event-lunar-fields" hidden><div class="lunar-date-grid">${lunarDateFields}</div><label class="checkbox-row">${inputMarkup({ type: 'checkbox', attributes: { id: 'event-lunar-leap', checked: initialLunar.leap } })} ${copy.leap}</label><div class="date-conversion-preview" id="event-lunar-preview"><i data-lucide="calendar-days"></i><span></span></div><div class="event-time-grid lunar-time-fields">${lunarTimeFields}</div></div>
			<div class="field event-all-day-field"><label class="checkbox-row">${inputMarkup({ type: 'checkbox', attributes: { id: 'event-all-day', checked: existing?.allDay } })} ${copy.allDay}</label></div>
			<div class="birthday-repeat" id="birthday-repeat" hidden><span>${copy.repeat}</span><strong>${copy.yearly}</strong></div>
			${formFieldMarkup({ label: copy.location, controlId: 'event-location', control: inputMarkup({ className: 'input', value: existing?.location ?? '', attributes: { id: 'event-location', maxlength: MAX_EVENT_LOCATION_CHARACTERS } }) })}
			${formFieldMarkup({ label: copy.description, controlId: 'event-description', control: textareaMarkup({ className: 'input', value: existing?.description ?? '', attributes: { id: 'event-description', maxlength: MAX_EVENT_DESCRIPTION_CHARACTERS } }) })}
			${dialogActionsMarkup([
				existing
					? buttonMarkup({
							label: copy.delete,
							tone: 'danger',
							className: 'danger-zone',
							attributes: { id: 'event-delete' },
						})
					: '',
				buttonMarkup({ label: copy.cancel, attributes: { id: 'event-cancel' } }),
				buttonMarkup({ label: copy.save, tone: 'primary', type: 'submit' }),
			])}
		</form>`;
		showModalDialog(dialog, { dismissOnBackdrop: true, onClose: () => resolve(null) });
		refreshIcons();
		dialog.querySelectorAll<HTMLSelectElement>('select').forEach((select) => enhanceSelect(select));
		const updateDatePreviews = () => {
			const solarValue = dialog.querySelector<HTMLInputElement>('#event-start')!.value;
			const solarDate = new Date(solarValue);
			const solarPreview = dialog.querySelector<HTMLElement>('#event-solar-preview span')!;
			solarPreview.textContent = Number.isFinite(solarDate.getTime()) ? lunarDatePreview(solarDate, locale) : '';
			const year = Number(dialog.querySelector<HTMLInputElement>('#event-lunar-year')!.value);
			const month = Number(dialog.querySelector<HTMLSelectElement>('#event-lunar-month')!.value);
			const day = Number(dialog.querySelector<HTMLSelectElement>('#event-lunar-day')!.value);
			const leap = dialog.querySelector<HTMLInputElement>('#event-lunar-leap')!.checked;
			const lunarPreview = dialog.querySelector<HTMLElement>('#event-lunar-preview span')!;
			try {
				const solar = Lunar.fromYmd(year, leap ? -month : month, day).getSolar();
				const converted = new Date(solar.getYear(), solar.getMonth() - 1, solar.getDay());
				lunarPreview.textContent = `${copy.datePreview} · ${formatDate(converted, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })}`;
				dialog.querySelector<HTMLElement>('#event-lunar-preview')!.classList.remove('invalid');
			} catch {
				lunarPreview.textContent = copy.invalidLunar;
				dialog.querySelector<HTMLElement>('#event-lunar-preview')!.classList.add('invalid');
			}
		};
		const setState = () => {
			dialog
				.querySelectorAll<HTMLElement>('[data-event-kind]')
				.forEach((button) => setControlPressed(button, button.dataset.eventKind === kind));
			dialog
				.querySelectorAll<HTMLElement>('[data-calendar-system]')
				.forEach((button) => setControlPressed(button, button.dataset.calendarSystem === calendarSystem));
			const solarFields = dialog.querySelector<HTMLElement>('#event-solar-fields')!;
			const lunarFields = dialog.querySelector<HTMLElement>('#event-lunar-fields')!;
			solarFields.hidden = calendarSystem !== 'solar';
			lunarFields.hidden = calendarSystem !== 'lunar';
			dialog.querySelectorAll<HTMLElement>('.event-end-field').forEach((field) => (field.hidden = kind === 'birthday'));
			dialog.querySelector<HTMLElement>('.event-all-day-field')!.hidden = kind === 'birthday';
			dialog.querySelector<HTMLElement>('#birthday-repeat')!.hidden = kind !== 'birthday';
			dialog.querySelector<HTMLElement>('.lunar-time-fields')!.hidden = kind === 'birthday';
			const allDay = dialog.querySelector<HTMLInputElement>('#event-all-day')!;
			if (kind === 'birthday') allDay.checked = true;
			updateDatePreviews();
		};
		dialog.querySelectorAll<HTMLElement>('[data-event-kind]').forEach((button) =>
			button.addEventListener('click', () => {
				kind = button.dataset.eventKind as 'event' | 'birthday';
				setState();
			}),
		);
		dialog.querySelectorAll<HTMLElement>('[data-calendar-system]').forEach((button) =>
			button.addEventListener('click', () => {
				calendarSystem = button.dataset.calendarSystem as 'solar' | 'lunar';
				setState();
			}),
		);
		setState();
		dialog
			.querySelectorAll<
				HTMLInputElement | HTMLSelectElement
			>('#event-start, #event-lunar-year, #event-lunar-month, #event-lunar-day, #event-lunar-leap')
			.forEach((input) => {
				input.addEventListener('input', updateDatePreviews);
				input.addEventListener('change', updateDatePreviews);
			});
		const finish = (result: 'saved' | 'deleted' | null) => {
			resolve(result);
			if (dialog.open) dialog.close(result ?? 'cancel');
		};
		const setBusy = (busy: boolean) => {
			inFlight = busy;
			dialog.querySelectorAll<HTMLButtonElement>('button').forEach((button) => (button.disabled = busy));
		};
		dialog.querySelector('#event-cancel')?.addEventListener('click', () => finish(null));
		dialog.querySelector('#event-delete')?.addEventListener('click', async () => {
			if (inFlight) return;
			if (!existing || !(await confirmAction(copy.deleteConfirm, existing.title))) return;
			setBusy(true);
			try {
				await api.deleteEvent(
					calendar.id,
					existing.uid,
					existing.etag,
					(existing as CalendarEvent & { resourceName?: string }).resourceName,
				);
				finish('deleted');
			} catch (error) {
				toast(errorMessage(error));
				if (dialog.open) setBusy(false);
			}
		});
		dialog.querySelector<HTMLFormElement>('#event-form')?.addEventListener('submit', async (event) => {
			event.preventDefault();
			if (inFlight) return;
			setBusy(true);
			const value = (id: string) => dialog.querySelector<HTMLInputElement>(id)!.value;
			try {
				const title = value('#event-title').trim();
				const location = value('#event-location');
				const description = dialog.querySelector<HTMLTextAreaElement>('#event-description')!.value;
				if (!title || title.length > MAX_EVENT_TITLE_CHARACTERS) throw new Error(copy.invalidTitle);
				if (location.length > MAX_EVENT_LOCATION_CHARACTERS) throw new Error(copy.longLocation);
				if (description.length > MAX_EVENT_DESCRIPTION_CHARACTERS) throw new Error(copy.longDescription);
				const allDay = kind === 'birthday' || dialog.querySelector<HTMLInputElement>('#event-all-day')!.checked;
				let eventStart: Date;
				let eventEnd: Date;
				let lunarDate: CalendarEvent['lunarDate'];
				if (calendarSystem === 'lunar') {
					const year = Number(value('#event-lunar-year'));
					const month = Number(value('#event-lunar-month'));
					const day = Number(value('#event-lunar-day'));
					const leap = dialog.querySelector<HTMLInputElement>('#event-lunar-leap')!.checked;
					let solar;
					try {
						solar = Lunar.fromYmd(year, leap ? -month : month, day).getSolar();
					} catch {
						toast(copy.invalidLunar);
						setBusy(false);
						return;
					}
					const [startHour, startMinute] = (kind === 'birthday' ? '00:00' : value('#event-start-time'))
						.split(':')
						.map(Number);
					const [endHour, endMinute] = (kind === 'birthday' ? '00:00' : value('#event-end-time'))
						.split(':')
						.map(Number);
					eventStart = new Date(solar.getYear(), solar.getMonth() - 1, solar.getDay(), startHour, startMinute);
					eventEnd = new Date(solar.getYear(), solar.getMonth() - 1, solar.getDay(), endHour, endMinute);
					if (allDay) {
						const normalized = normalizeAllDayRange(eventStart, eventStart, existingAllDaySpan);
						eventStart = normalized.start;
						eventEnd = normalized.end;
					} else if (eventEnd <= eventStart) eventEnd.setDate(eventEnd.getDate() + 1);
					lunarDate = { year, month, day, leap };
				} else {
					eventStart = new Date(value('#event-start'));
					eventEnd = kind === 'birthday' ? new Date(eventStart) : new Date(value('#event-end'));
					if (allDay) {
						const normalized = normalizeAllDayRange(eventStart, eventEnd, existingAllDaySpan);
						eventStart = normalized.start;
						eventEnd = normalized.end;
					}
				}
				await api.putEvent(calendar.id, {
					uid: existing?.uid,
					etag: existing?.etag,
					resourceName: (existing as (CalendarEvent & { resourceName?: string }) | undefined)?.resourceName,
					title,
					start: eventStart.toISOString(),
					end: eventEnd.toISOString(),
					allDay,
					location,
					description,
					kind,
					calendarSystem,
					recurrence: kind === 'birthday' ? 'yearly' : existing?.kind === 'birthday' ? undefined : existing?.recurrence,
					lunarDate,
				});
				finish('saved');
			} catch (error) {
				toast(errorMessage(error));
				if (dialog.open) setBusy(false);
			}
		});
		dialog.addEventListener(
			'cancel',
			(event) => {
				event.preventDefault();
				finish(null);
			},
			{ once: true },
		);
		dialog.querySelector<HTMLInputElement>('#event-title')?.focus();
	});
}
