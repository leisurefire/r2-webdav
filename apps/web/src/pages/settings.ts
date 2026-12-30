import { validModelId } from '../api/modelId';
import { isTestSession } from '../api/localTestAccount';
import { settingsText } from '../i18n/settings';
import { formatYears, formatDateTime } from '../i18n/format';
import type { DeviceSession } from '@r2-webdav/shared-types';
import { Trash2 } from 'lucide';
import {
	API_BASE,
	aiModelForAction,
	api,
	availableAiModels,
	saveAiModelForAction,
	saveAvailableAiModels,
	type AiAction,
} from '../api/client';
import { confirmAction, errorMessage, html, loadingMarkup, navigate, refreshIcons, render, toast } from '../shell';
import { locale, setLocale, t, type Locale, type MessageKey } from '../i18n';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { onDisconnect } from '../ui/lifecycle';
import { isDesktop } from '../platform/desktop';
import {
	closeSettingsWindow,
	initializeSettingsSync,
	isSettingsWindow,
	listenForSettingsTab,
	openDesktopSettings,
	parseSettingsTab,
	type SettingsTab,
} from '../platform/desktopSettings';
import { enhanceSelect, type CustomSelectHandle } from '../ui/dropdown';
import {
	brandMarkup,
	buttonMarkup,
	controlButtonMarkup,
	emptyStateMarkup,
	errorBannerMarkup,
	formFieldMarkup,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
	optionMarkup,
	selectMarkup,
} from '../ui/markup';
import { tryGetLocalStorage, trySetLocalStorage } from '../utils/storage';
import { CHINA_HOLIDAY_YEARS } from './calendarHolidayData';
import { aboutMarkup, installLicenseReaders } from './settingsAbout';

export type { SettingsTab } from '../platform/desktopSettings';

let settingsCleanup: (() => void) | undefined;

export function disposeSettings(): void {
	settingsCleanup?.();
	settingsCleanup = undefined;
}

const tabs: Array<{ id: SettingsTab; icon: string; key: MessageKey }> = [
	{ id: 'connection', icon: 'cloud', key: 'settingsConnection' },
	{ id: 'language', icon: 'languages', key: 'settingsLanguage' },
	{ id: 'calendar', icon: 'calendar-days', key: 'calendar' },
	{ id: 'ai', icon: 'sparkles', key: 'settingsAi' },
	{ id: 'devices', icon: 'laptop', key: 'devices' },
	{ id: 'about', icon: 'info', key: 'about' },
];

const aiActions: Array<{ id: AiAction; key: MessageKey }> = [
	{ id: 'calendar', key: 'aiActionCalendar' },
	{ id: 'chat', key: 'aiActionChat' },
	{ id: 'generate', key: 'aiActionGenerate' },
	{ id: 'summarize', key: 'aiActionSummarize' },
	{ id: 'polish', key: 'aiActionPolish' },
	{ id: 'rewrite', key: 'aiActionRewrite' },
];

function aiModelField(action: (typeof aiActions)[number], models: string[]): string {
	const current = aiModelForAction(action.id);
	const known = models.includes(current);
	const actionLabel = t(action.key);
	return formFieldMarkup({
		label: actionLabel,
		controlId: `ai-model-${action.id}`,
		className: 'settings-model-field',
		control: `${selectMarkup({
			className: 'input',
			attributes: { id: `ai-model-${action.id}`, 'data-ai-model-select': action.id },
			options: `${models.map((model) => optionMarkup({ value: model, label: model, selected: model === current })).join('')}${optionMarkup({ value: '__custom__', label: settingsText('customModel'), selected: !known })}`,
		})}${inputMarkup({
			className: 'input settings-custom-model',
			value: known ? '' : current,
			attributes: {
				'data-ai-model-custom': action.id,
				'aria-label': settingsText('modelLabel', { task: actionLabel }),
				'aria-describedby': `model-hint-${action.id}`,
				placeholder: settingsText('modelId'),
				autocomplete: 'off',
				spellcheck: 'false',
				hidden: known,
			},
		})}<small class="settings-model-hint" role="status" id="model-hint-${action.id}" hidden>${html(settingsText('modelSyntax'))}</small>`,
	});
}

function endpointMarkup(protocol: 'webdav' | 'caldav', origin: string): string {
	const web = protocol === 'webdav';
	const label = t(web ? 'webdavUrl' : 'caldavUrl');
	const id = `settings-${protocol}-url`;
	const value = web ? `${origin}/` : `${origin}/caldav/`;
	return formFieldMarkup({
		label,
		controlId: id,
		description: settingsText(web ? 'webdavHint' : 'caldavHint'),
		control: `<div class="input-row">${inputMarkup({ className: 'input', value, attributes: { id, readonly: true, spellcheck: 'false' } })}${iconButtonMarkup({ icon: 'copy', label: `${t('copy')} ${label}`, className: 'button icon-button', attributes: { 'data-copy': value, 'data-url-label': label } })}</div>`,
	});
}

function deviceMarkup(device: DeviceSession): string {
	return `<article class="settings-device-card">
		<div class="device-icon"><i data-lucide="${device.type === 'mobile' ? 'smartphone' : 'laptop'}"></i></div>
		<div class="device-info"><div><h3>${html(device.name)}</h3>${device.current ? `<span class="current-badge"><span class="status-dot"></span>${t('currentDevice')}</span>` : ''}</div><p>${html(device.browser)} · ${html(device.platform)}${device.ip ? ` · ${html(device.ip)}` : ''}</p><dl><div><dt>${t('lastActive')}</dt><dd>${formatDateTime(new Date(device.lastSeenAt))}</dd></div><div><dt>${t('expires')}</dt><dd>${formatDateTime(new Date(device.expiresAt))}</dd></div></dl></div>
		${buttonMarkup({ label: t('revoke'), tone: device.current ? 'danger' : 'neutral', attributes: { 'data-revoke': device.id } })}
	</article>`;
}

export async function openSettingsModal(initialTab: SettingsTab = 'connection'): Promise<void> {
	if (isDesktop && !isSettingsWindow) return openDesktopSettings(initialTab);
	if (isSettingsWindow) return renderSettingsWindow(initialTab);
	await mountSettings(initialTab, false);
}

export async function renderSettingsWindow(initialTab: SettingsTab = 'connection'): Promise<void> {
	await mountSettings(parseSettingsTab(initialTab), true);
}

async function mountSettings(initialTab: SettingsTab, standalone: boolean): Promise<void> {
	disposeSettings();
	const davOrigin = API_BASE || location.origin;
	const local = isTestSession();
	let models = availableAiModels();
	const calendarWeekStart = tryGetLocalStorage('r2_calendar_week_start') === 'sunday' ? 'sunday' : 'monday';
	const calendarLunar = tryGetLocalStorage('r2_calendar_lunar') !== '0';
	const calendarChinaHolidays = tryGetLocalStorage('r2_calendar_china_holidays') !== '0';
	const dialog = standalone ? document.createElement('main') : createModalDialog('large', 'settings-dialog');
	dialog.id = standalone ? 'settings-window' : 'settings-dialog';
	if (standalone) dialog.className = 'settings-window';
	dialog.setAttribute('aria-labelledby', `settings-modal-title-${initialTab}`);
	const settingsTabs = tabs
		.map((tab) =>
			controlButtonMarkup({
				content: `${iconMarkup(tab.icon)}<span>${t(tab.key)}</span>`,
				className: tab.id === initialTab ? 'active' : undefined,
				attributes: {
					role: 'tab',
					id: `settings-tab-${tab.id}`,
					'aria-controls': `settings-panel-${tab.id}`,
					'aria-selected': tab.id === initialTab,
					tabindex: tab.id === initialTab ? 0 : -1,
					'data-settings-tab': tab.id,
				},
			}),
		)
		.join('');
	const languageOptions = [
		optionMarkup({ value: 'en', label: t('english'), selected: locale === 'en' }),
		optionMarkup({ value: 'zh', label: t('chinese'), selected: locale === 'zh' }),
	].join('');
	const weekOptions = [
		optionMarkup({
			value: 'monday',
			label: settingsText('monday'),
			selected: calendarWeekStart === 'monday',
		}),
		optionMarkup({
			value: 'sunday',
			label: settingsText('sunday'),
			selected: calendarWeekStart === 'sunday',
		}),
	].join('');
	dialog.innerHTML = `<div class="settings-modal-shell">
		${standalone ? '' : iconButtonMarkup({ icon: 'x', label: settingsText('close'), className: 'row-action settings-modal-close', attributes: { 'data-settings-close': true } })}
		<div class="settings-modal-body">
			<aside class="settings-sidebar"><div class="settings-sidebar-head">${brandMarkup({ compact: true })}<span class="settings-caption">${t('settings')}</span></div><nav class="settings-tabs" role="tablist" aria-label="${t('settings')}">${settingsTabs}</nav></aside>
			<div class="settings-panels">
		<section role="tabpanel" id="settings-panel-connection" aria-labelledby="settings-tab-connection" data-settings-panel="connection"><header class="settings-modal-head"><h2 id="settings-modal-title-connection">${t('settingsConnection')}</h2><p>${settingsText('connectionHint')}</p></header>
					${endpointMarkup('webdav', davOrigin)}
					${endpointMarkup('caldav', davOrigin)}
				</section>
				<section role="tabpanel" id="settings-panel-language" aria-labelledby="settings-tab-language" data-settings-panel="language" hidden><header class="settings-modal-head"><h2 id="settings-modal-title-language">${t('settingsLanguage')}</h2><p>${t('settingsLanguageHint')}</p></header>${formFieldMarkup({ label: t('settingsLanguage'), controlId: 'language-select', control: selectMarkup({ options: languageOptions, className: 'input', attributes: { id: 'language-select' } }) })}</section>
				<section role="tabpanel" id="settings-panel-calendar" aria-labelledby="settings-tab-calendar" data-settings-panel="calendar" hidden><header class="settings-modal-head"><h2 id="settings-modal-title-calendar">${settingsText('calendar')}</h2><p>${settingsText('calendarHint')}</p></header>
					${formFieldMarkup({ label: settingsText('weekRange'), controlId: 'calendar-week-start', control: selectMarkup({ options: weekOptions, className: 'input', attributes: { id: 'calendar-week-start' } }), description: settingsText('weekHint') })}
					<div class="settings-calendar-group"><h3>${settingsText('displayed')}</h3><label class="settings-toggle-row"><span>${iconMarkup('moon-star')}<span><strong>${settingsText('lunar')}</strong><small>${settingsText('lunarHint')}</small></span></span>${inputMarkup({ type: 'checkbox', attributes: { id: 'calendar-lunar-setting', checked: calendarLunar } })}</label></div>
					<div class="settings-calendar-group"><h3>${settingsText('holidays')}</h3><label class="settings-toggle-row"><span>${iconMarkup('flag')}<span><strong>${settingsText('holidayYears', { years: formatYears(CHINA_HOLIDAY_YEARS) })}</strong><small>${settingsText('holidayHint')}</small></span></span>${inputMarkup({ type: 'checkbox', attributes: { id: 'calendar-china-holidays-setting', checked: calendarChinaHolidays } })}</label></div>
				</section>
				<section role="tabpanel" id="settings-panel-ai" aria-labelledby="settings-tab-ai" data-settings-panel="ai" hidden><header class="settings-modal-head"><h2 id="settings-modal-title-ai">${t('settingsAi')}</h2><p>${t('settingsAiHint')}</p></header>
					<div class="settings-ai-grid"></div>
					<div class="settings-inline-action">${local ? '' : buttonMarkup({ label: t('aiPullModels'), icon: 'refresh-cw', attributes: { id: 'ai-pull-models' } })}<span class="muted">${settingsText(local ? 'testModels' : 'modelsHint')}</span></div>
					<div class="settings-ai-notice">${iconMarkup('info')}<p data-ai-privacy-notice>${html(settingsText('aiDisclosure'))}</p></div>
				</section>
				<section role="tabpanel" id="settings-panel-devices" aria-labelledby="settings-tab-devices" data-settings-panel="devices" hidden><header class="settings-modal-head"><h2 id="settings-modal-title-devices">${settingsText('devices')}</h2><p>${t('devicesDesc')}</p></header><div class="settings-device-list" data-settings-devices>${loadingMarkup(true)}</div></section>
				<section role="tabpanel" id="settings-panel-about" aria-labelledby="settings-tab-about" data-settings-panel="about" hidden>${aboutMarkup()}</section>
			</div>
		</div>
	</div>`;
	let disposed = false;
	const cleanups: Array<() => void> = [];
	cleanups.push(installLicenseReaders(dialog.querySelector<HTMLElement>('#settings-panel-about')!));
	const dropdowns: CustomSelectHandle[] = [];
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		for (const cleanup of cleanups) cleanup();
		for (const dropdown of dropdowns) dropdown.destroy();
		dialog.remove();
	};
	settingsCleanup = dispose;
	if (standalone) {
		const app = document.querySelector('#app');
		if (!app) throw new Error('Settings window is missing its app root');
		app.replaceChildren(dialog);
		cleanups.push(onDisconnect(dialog, dispose));
	} else showModalDialog(dialog as HTMLDialogElement, { dismissOnBackdrop: true, onClose: dispose });
	refreshIcons();
	let activeTab = initialTab;
	let devicesLoaded = false;
	let devicesLoading = false;
	const close = () => {
		if (standalone) void closeSettingsWindow().catch((error) => toast(errorMessage(error)));
		else (dialog as HTMLDialogElement).close();
	};
	const loadDevices = async (force = false) => {
		if (devicesLoading || (devicesLoaded && !force)) return;
		const host = dialog.querySelector<HTMLElement>('[data-settings-devices]');
		if (!host) return;
		if (local) {
			devicesLoaded = true;
			host.innerHTML = emptyStateMarkup(settingsText('testDevices'), { icon: 'laptop', compact: true });
			refreshIcons();
			return;
		}
		devicesLoading = true;
		host.innerHTML = loadingMarkup(true);
		try {
			const devices = await api.devices();
			if (disposed || !dialog.isConnected) return;
			devicesLoaded = true;
			host.innerHTML =
				devices.map(deviceMarkup).join('') || emptyStateMarkup(settingsText('noDevices'), { compact: true });
			refreshIcons();
			host.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((button) => {
				button.addEventListener('click', async () => {
					if (button.disabled) return;
					const device = devices.find((item) => item.id === button.dataset.revoke);
					if (
						!device ||
						!(await confirmAction(
							settingsText('signOutDevice', { name: device.name }),
							settingsText('signOutHint'),
							t('revoke'),
						))
					)
						return;
					if (disposed) return;
					button.disabled = true;
					try {
						const result = await api.deleteDevice(button.dataset.revoke!);
						if (result.current) {
							if (standalone) close();
							else {
								close();
								navigate('/login');
							}
						} else await loadDevices(true);
					} catch (error) {
						if (!disposed) toast(errorMessage(error));
					} finally {
						button.disabled = false;
					}
				});
			});
		} catch (error) {
			if (disposed || !dialog.isConnected) return;
			host.innerHTML =
				errorBannerMarkup(errorMessage(error)) +
				buttonMarkup({ label: settingsText('retry'), icon: 'refresh-cw', attributes: { 'data-retry-devices': true } });
			host.querySelector('[data-retry-devices]')?.addEventListener('click', () => void loadDevices(true));
			refreshIcons();
		} finally {
			devicesLoading = false;
		}
	};
	const panels = dialog.querySelector<HTMLElement>('.settings-panels')!;
	const scrollPositions = new Map<SettingsTab, number>();
	const activate = (tab: SettingsTab) => {
		if (disposed) return;
		scrollPositions.set(activeTab, panels.scrollTop);
		activeTab = tab;
		dialog.setAttribute('aria-labelledby', `settings-modal-title-${tab}`);
		dialog.querySelectorAll<HTMLElement>('[data-settings-tab]').forEach((button) => {
			const active = button.dataset.settingsTab === tab;
			button.classList.toggle('active', active);
			button.setAttribute('aria-selected', String(active));
			button.tabIndex = active ? 0 : -1;
			if (active && !standalone) button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
		});
		dialog
			.querySelectorAll<HTMLElement>('[data-settings-panel]')
			.forEach((panel) => (panel.hidden = panel.dataset.settingsPanel !== tab));
		if (tab === 'devices') void loadDevices();
		if (tab === 'ai') initializeAiControls();
		panels.scrollTop = scrollPositions.get(tab) ?? 0;
	};
	dialog
		.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')
		.forEach((button) => button.addEventListener('click', () => activate(button.dataset.settingsTab as SettingsTab)));
	dialog.querySelector<HTMLElement>('.settings-tabs')?.addEventListener('keydown', (event) => {
		if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
		const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')];
		const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
		const nextRow = buttons.findIndex((button) => button.offsetTop > buttons[0].offsetTop);
		const stride = (event.key === 'ArrowDown' || event.key === 'ArrowUp') && nextRow > 0 ? nextRow : 1;
		const index =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? buttons.length - 1
					: (current + (forward ? stride : -stride) + buttons.length) % buttons.length;
		event.preventDefault();
		buttons[index].focus();
		activate(buttons[index].dataset.settingsTab as SettingsTab);
	});
	dialog.querySelector('[data-settings-close]')?.addEventListener('click', close);
	dialog.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((button) =>
		button.addEventListener('click', async () => {
			const label = button.dataset.urlLabel!;
			const input = button.parentElement!.querySelector<HTMLInputElement>('input')!;
			let copied = false;
			try {
				await navigator.clipboard.writeText(input.value);
				copied = true;
			} catch {
				if (disposed || activeTab !== 'connection') return;
				input.focus();
				input.select();
				try {
					copied = document.execCommand?.('copy') ?? false;
				} catch {
					/* The selected URL remains ready for manual copy. */
				}
			}
			if (disposed || activeTab !== 'connection') return;
			toast(copied ? settingsText('copiedUrl', { label }) : settingsText('copySelection'));
		}),
	);
	dialog.querySelector<HTMLSelectElement>('#language-select')?.addEventListener('change', (event) => {
		setLocale((event.target as HTMLSelectElement).value as Locale);
		trySetLocalStorage('r2_locale', locale);
		document.dispatchEvent(new CustomEvent('truespace:locale-changed'));
		if (standalone) void renderSettingsWindow('language');
		else {
			close();
			void render().then(() => openSettingsModal('language'));
		}
	});
	const languageSelect = dialog.querySelector<HTMLSelectElement>('#language-select');
	if (languageSelect) dropdowns.push(enhanceSelect(languageSelect));
	const calendarWeekStartSelect = dialog.querySelector<HTMLSelectElement>('#calendar-week-start');
	let calendarWeekDropdown: CustomSelectHandle | undefined;
	if (calendarWeekStartSelect) {
		calendarWeekDropdown = enhanceSelect(calendarWeekStartSelect);
		dropdowns.push(calendarWeekDropdown);
		calendarWeekStartSelect.addEventListener('change', () => {
			trySetLocalStorage('r2_calendar_week_start', calendarWeekStartSelect.value);
			document.dispatchEvent(new CustomEvent('truespace:calendar-settings-changed'));
		});
	}
	dialog.querySelector<HTMLInputElement>('#calendar-lunar-setting')?.addEventListener('change', (event) => {
		trySetLocalStorage('r2_calendar_lunar', (event.currentTarget as HTMLInputElement).checked ? '1' : '0');
		document.dispatchEvent(new CustomEvent('truespace:calendar-settings-changed'));
	});
	dialog.querySelector<HTMLInputElement>('#calendar-china-holidays-setting')?.addEventListener('change', (event) => {
		trySetLocalStorage('r2_calendar_china_holidays', (event.currentTarget as HTMLInputElement).checked ? '1' : '0');
		document.dispatchEvent(new CustomEvent('truespace:calendar-settings-changed'));
	});
	const showModelHint = (custom: HTMLInputElement, invalid: boolean) => {
		custom.setAttribute('aria-invalid', String(invalid));
		const hint = dialog.querySelector<HTMLElement>(`#model-hint-${custom.dataset.aiModelCustom}`)!;
		hint.hidden = !invalid;
	};
	const modelDropdowns = new Map<HTMLSelectElement, CustomSelectHandle>();
	const refreshModelSelects = () => {
		dialog.querySelectorAll<HTMLSelectElement>('[data-ai-model-select]').forEach((select) => {
			const action = select.dataset.aiModelSelect as AiAction;
			const current = aiModelForAction(action);
			const custom = dialog.querySelector<HTMLInputElement>(`[data-ai-model-custom="${action}"]`);
			const isCustom = !models.includes(current);
			select.replaceChildren(
				...models.map((model) => new Option(model, model, false, model === current)),
				new Option(settingsText('customModel'), '__custom__', false, isCustom),
			);
			if (custom) {
				custom.hidden = !isCustom;
				if (isCustom && document.activeElement !== custom) custom.value = current;
				showModelHint(custom, isCustom && !validModelId(custom.value.trim()));
			}
			modelDropdowns.get(select)?.refresh();
		});
	};
	let aiControlsInitialized = false;
	const initializeAiControls = () => {
		if (aiControlsInitialized) return;
		aiControlsInitialized = true;
		const grid = dialog.querySelector<HTMLElement>('.settings-ai-grid');
		if (grid) grid.innerHTML = aiActions.map((action) => aiModelField(action, models)).join('');
		dialog.querySelectorAll<HTMLSelectElement>('[data-ai-model-select]').forEach((select) => {
			select.addEventListener('change', () => {
				const action = select.dataset.aiModelSelect as AiAction;
				const custom = dialog.querySelector<HTMLInputElement>(`[data-ai-model-custom="${action}"]`);
				const isCustom = select.value === '__custom__';
				if (custom) {
					custom.hidden = !isCustom;
					showModelHint(custom, false);
				}
				if (isCustom) custom?.focus();
				else saveAiModelForAction(action, select.value);
			});
			const dropdown = enhanceSelect(select, {
				searchable: true,
				searchPlaceholder: settingsText('searchModels'),
				getActions: (option) =>
					option.value === '__custom__'
						? []
						: [{ id: 'remove', label: settingsText('removeModel'), icon: Trash2, danger: true }],
				onAction: (_action, option) => {
					models = models.filter((model) => model !== option.value);
					saveAvailableAiModels(models);
					refreshModelSelects();
				},
			});
			modelDropdowns.set(select, dropdown);
			dropdowns.push(dropdown);
		});
		dialog.querySelectorAll<HTMLInputElement>('[data-ai-model-custom]').forEach((input) => {
			const save = () => {
				if (input.hidden) return;
				const model = input.value.trim();
				const valid = validModelId(model);
				showModelHint(input, !valid);
				if (valid) saveAiModelForAction(input.dataset.aiModelCustom as AiAction, model);
			};
			// A native close need not blur the WebView's focused control first.
			input.addEventListener('input', save);
			input.addEventListener('change', save);
			input.addEventListener('blur', save);
		});
	};
	dialog.querySelector<HTMLButtonElement>('#ai-pull-models')?.addEventListener('click', async (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		if (button.disabled) return;
		const text = button.querySelector('span');
		button.disabled = true;
		if (text) text.textContent = t('aiPullModelsBusy');
		try {
			const remoteModels = await api.aiModels();
			if (disposed) return;
			if (!remoteModels.length) throw new Error(settingsText('noModels'));
			saveAvailableAiModels(remoteModels);
			models = availableAiModels();
			refreshModelSelects();
			toast(t('aiPullModelsDone'));
		} catch (error) {
			if (!disposed) toast(errorMessage(error));
		} finally {
			button.disabled = false;
			if (text) text.textContent = t('aiPullModels');
		}
	});
	activate(activeTab);
	if (standalone) {
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
			// The first Escape dismisses a select menu; the next closes the window.
			if (document.querySelector('.custom-select-trigger[aria-expanded="true"]')) return;
			event.preventDefault();
			close();
		};
		document.addEventListener('keydown', escape);
		cleanups.push(() => document.removeEventListener('keydown', escape));
		cleanups.push(
			initializeSettingsSync({
				onLocaleChange: () => {
					if (!disposed) return renderSettingsWindow(activeTab);
				},
				onPreferenceChange: (key) => {
					if (disposed) return;
					if (key === null || key.startsWith('r2_ai_')) {
						models = availableAiModels();
						refreshModelSelects();
					}
					if (key === null || key.startsWith('r2_calendar_')) {
						if (calendarWeekStartSelect) {
							calendarWeekStartSelect.value =
								tryGetLocalStorage('r2_calendar_week_start') === 'sunday' ? 'sunday' : 'monday';
							calendarWeekDropdown?.refresh();
						}
						for (const [id, storageKey] of [
							['calendar-lunar-setting', 'r2_calendar_lunar'],
							['calendar-china-holidays-setting', 'r2_calendar_china_holidays'],
						]) {
							const input = dialog.querySelector<HTMLInputElement>(`#${id}`);
							if (input) input.checked = tryGetLocalStorage(storageKey) !== '0';
						}
					}
				},
			}),
		);
		const unlisten = await listenForSettingsTab(activate);
		if (disposed) unlisten();
		else cleanups.push(unlisten);
	}
}
