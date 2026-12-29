export type MarkupAttributeValue = string | number | boolean | null | undefined;

export function classNames(...values: Array<string | false | null | undefined>): string {
	return values.filter((value): value is string => Boolean(value)).join(' ');
}

export function html(value: unknown): string {
	return String(value ?? '').replace(
		/[&<>"']/g,
		(char) =>
			({
				'&': '&amp;',
				'<': '&lt;',
				'>': '&gt;',
				'"': '&quot;',
				"'": '&#039;',
			})[char]!,
	);
}

export function isSafeMarkupAttribute(name: string): boolean {
	return /^[a-z][\w:-]*$/i.test(name) && !/^on/i.test(name) && name.toLowerCase() !== 'srcdoc';
}

export function markupAttributes(attributes: Record<string, MarkupAttributeValue> = {}): string {
	return Object.entries(attributes)
		.filter(([name, value]) => isSafeMarkupAttribute(name) && value != null)
		.filter(([name, value]) => value !== false || name.startsWith('aria-'))
		.map(([name, value]) => (value === true && !name.startsWith('aria-') ? name : `${name}="${html(value)}"`))
		.join(' ');
}

/** Shared identity for the application shell and entry surfaces. */
export function brandMarkup(options: { className?: string; compact?: boolean } = {}): string {
	const logo = options.compact
		? '<span class="brand-logo shell-brand-logo" aria-hidden="true"></span>'
		: '<img class="brand-logo" src="/truespace.svg" alt="" width="24" height="24">';
	return `<span class="${html(classNames('ui-brand', options.className))}">${logo}<span class="brand-full">TrueSpace</span></span>`;
}

export interface ActionCardOptions {
	title: string;
	description: string;
	icon: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

/** A single accessible action; all copy is text, never caller-supplied HTML. */
export function actionCardMarkup(options: ActionCardOptions): string {
	return controlButtonMarkup({
		content: `<span class="ui-action-card-icon">${iconMarkup(options.icon)}</span><span class="ui-action-card-copy"><strong>${html(options.title)}</strong><small>${html(options.description)}</small></span>${iconMarkup('chevron-right', 'ui-action-card-arrow')}`,
		className: classNames('ui-action-card', options.className),
		attributes: options.attributes,
	});
}

/** Negative offsets give the indicator a full trail even on its first frame. */
export const spinnerMarkup = `<svg class="activity-indicator" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">${Array.from(
	{ length: 8 },
	(_, i) =>
		`<rect x="10.6" y="0.5" width="2.8" height="6.5" rx="1.4" transform="rotate(${i * 45} 12 12)" style="--phase:${i / 8 - 1}"/>`,
).join('')}</svg>`;

export function loadingStateMarkup(label: string, compact = false): string {
	return `<div class="${classNames('true-loading', compact && 'compact')}" role="status" aria-label="${html(label)}">${spinnerMarkup}<span class="visually-hidden">${html(label)}</span></div>`;
}

export interface IconButtonOptions {
	icon: string;
	label: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

export type ButtonTone = 'neutral' | 'primary' | 'danger';
export type ButtonType = 'button' | 'submit' | 'reset';

export interface ControlButtonOptions {
	/** Trusted child markup. Dynamic text must be escaped before it is passed here. */
	content: string;
	type?: ButtonType;
	tone?: ButtonTone;
	className?: string;
	title?: string;
	label?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

/**
 * Render the native button at the root of every Light DOM command component.
 * Keeping the native element as the interaction root preserves form, focus,
 * event delegation, and accessibility behavior without a wrapper or shadow tree.
 */
export function controlButtonMarkup(options: ControlButtonOptions): string {
	const attributes = markupAttributes({
		...options.attributes,
		type: options.type ?? 'button',
		class: classNames('ui-control', options.className, options.tone && options.tone !== 'neutral' ? options.tone : ''),
		title: options.title,
		...(options.label === undefined ? {} : { 'aria-label': options.label }),
	});
	return `<button ${attributes}>${options.content}</button>`;
}

export function iconButtonMarkup(options: IconButtonOptions): string {
	return controlButtonMarkup({
		content: iconMarkup(options.icon),
		className: options.className ?? 'row-action',
		title: options.label,
		label: options.label,
		attributes: options.attributes,
	});
}

export function iconMarkup(icon: string, className?: string): string {
	const attributes = markupAttributes({
		class: className,
		'data-lucide': icon,
		'aria-hidden': true,
	});
	return `<i ${attributes}></i>`;
}

export interface ButtonOptions {
	label: string;
	icon?: string;
	iconPosition?: 'start' | 'end';
	tone?: ButtonTone;
	type?: ButtonType;
	className?: string;
	title?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

/** Build a standard text command. Page code supplies behavior, not button structure. */
export function buttonMarkup(options: ButtonOptions): string {
	const icon = options.icon ? iconMarkup(options.icon) : '';
	const label = `<span>${html(options.label)}</span>`;
	return controlButtonMarkup({
		content: options.iconPosition === 'end' ? `${label}${icon}` : `${icon}${label}`,
		type: options.type,
		className: classNames('button', options.tone && options.tone !== 'neutral' ? options.tone : '', options.className),
		title: options.title,
		attributes: options.attributes,
	});
}

export function iconToolbarMarkup(buttons: IconButtonOptions[], className = 'sidebar-context-tools'): string {
	return `<div class="${html(className)}">${buttons.map(iconButtonMarkup).join('')}</div>`;
}

export interface NavigationButtonOptions {
	label: string;
	icon: string;
	path: string;
	active?: boolean;
}

export function navigationButtonMarkup(options: NavigationButtonOptions): string {
	const commandId =
		options.path === '/files'
			? 'navigate.files'
			: options.path === '/calendar'
				? 'navigate.calendar'
				: options.path === '/notes'
					? 'navigate.notes'
					: options.path === '/links'
						? 'navigate.links'
						: undefined;
	return controlButtonMarkup({
		content: `${iconMarkup(options.icon)}<span>${html(options.label)}</span>`,
		className: classNames('nav-button', options.active && 'active'),
		label: options.label,
		title: options.label,
		attributes: {
			'data-route': options.path,
			'aria-current': options.active ? 'page' : undefined,
			'data-command-id': commandId,
		},
	});
}

export interface MenuItemOptions {
	label: string;
	icon?: string;
	trailingIcon?: string;
	trailingIconClassName?: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function menuItemMarkup(options: MenuItemOptions): string {
	return controlButtonMarkup({
		content: `${options.icon ? iconMarkup(options.icon) : ''}<span>${html(options.label)}</span>${
			options.trailingIcon ? iconMarkup(options.trailingIcon, options.trailingIconClassName) : ''
		}`,
		className: options.className,
		attributes: { role: 'menuitem', ...options.attributes },
	});
}

export interface AssistantActionButtonOptions {
	label: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

/** Keep every page-level AI command visually and semantically identical. */
export function assistantActionButtonMarkup(options: AssistantActionButtonOptions): string {
	return iconButtonMarkup({
		icon: 'sparkles',
		label: options.label,
		className: classNames('row-action', 'assistant-action-button', options.className),
		attributes: options.attributes,
	});
}

export interface ActionMenuOptions {
	label: string;
	items: string;
	icon?: string;
	className?: string;
	popoverClassName?: string;
	leading?: string;
	toggleClassName?: string;
	toggleAttributes?: Record<string, MarkupAttributeValue>;
}

export function actionMenuMarkup(options: ActionMenuOptions): string {
	const className = ['action-menu', options.className ?? ''].filter(Boolean).join(' ');
	const popoverClassName = ['action-menu-popover', options.popoverClassName ?? ''].filter(Boolean).join(' ');
	const toggle = iconButtonMarkup({
		icon: options.icon ?? 'more-horizontal',
		label: options.label,
		className: options.toggleClassName,
		attributes: {
			'data-menu-toggle': true,
			'aria-expanded': false,
			'aria-haspopup': 'menu',
			...options.toggleAttributes,
		},
	});
	return `<div class="${html(className)}" data-action-menu>${options.leading ?? ''}${toggle}<div class="${html(popoverClassName)}" data-menu-popover role="menu">${options.items}</div></div>`;
}

export interface EmptyStateOptions {
	icon?: string;
	description?: string;
	compact?: boolean;
	className?: string;
}

export interface FormFieldOptions {
	label: string;
	control: string;
	controlId?: string;
	description?: string;
	className?: string;
}

export interface InputOptions {
	type?: string;
	className?: string;
	value?: string | number;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function inputMarkup(options: InputOptions = {}): string {
	const attributes = markupAttributes({
		...options.attributes,
		type: options.type,
		class: classNames('ui-input', options.className),
		value: options.value,
	});
	return `<input ${attributes}>`;
}

export interface TextareaOptions {
	value?: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function textareaMarkup(options: TextareaOptions = {}): string {
	const attributes = markupAttributes({ ...options.attributes, class: classNames('ui-input', options.className) });
	return `<textarea ${attributes}>${html(options.value)}</textarea>`;
}

export interface SelectOptions {
	/** Trusted option or optgroup markup. */
	options?: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function selectMarkup(options: SelectOptions = {}): string {
	const attributes = markupAttributes({ ...options.attributes, class: classNames('ui-input', options.className) });
	return `<select ${attributes}>${options.options ?? ''}</select>`;
}

export interface OptionMarkupOptions {
	label: string;
	value: string | number;
	selected?: boolean;
	disabled?: boolean;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function optionMarkup(options: OptionMarkupOptions): string {
	const attributes = markupAttributes({
		...options.attributes,
		value: options.value,
		selected: options.selected,
		disabled: options.disabled,
	});
	return `<option ${attributes}>${html(options.label)}</option>`;
}

/** Wrap a trusted control markup fragment in the shared field layout. */
export function formFieldMarkup(options: FormFieldOptions): string {
	const className = classNames('field', options.className);
	const labelAttributes = markupAttributes({ for: options.controlId });
	return `<div class="${html(className)}"><label${labelAttributes ? ` ${labelAttributes}` : ''}>${html(options.label)}</label>${options.control}${options.description ? `<small>${html(options.description)}</small>` : ''}</div>`;
}

export function dialogActionsMarkup(actions: string[], className = ''): string {
	return `<div class="${html(classNames('dialog-actions', className))}">${actions.join('')}</div>`;
}

export interface SegmentItemOptions {
	label: string;
	compactIcon?: string;
	active?: boolean;
	disabled?: boolean;
	attributes?: Record<string, MarkupAttributeValue>;
}

export interface SegmentControlOptions {
	items: SegmentItemOptions[];
	label?: string;
	compact?: boolean;
	className?: string;
}

export function segmentControlMarkup(options: SegmentControlOptions): string {
	const attributes = markupAttributes({
		class: classNames('segment-control', options.compact && 'compact', options.className),
		role: 'group',
		'aria-label': options.label,
	});
	const items = options.items
		.map((item) => {
			return controlButtonMarkup({
				content: `${item.compactIcon ? iconMarkup(item.compactIcon, 'segment-icon') : ''}<span>${html(item.label)}</span>`,
				label: item.compactIcon ? item.label : undefined,
				title: item.compactIcon ? item.label : undefined,
				className: item.active ? 'active' : undefined,
				attributes: {
					...item.attributes,
					disabled: item.disabled,
					'aria-pressed': item.active ?? false,
				},
			});
		})
		.join('');
	return `<div ${attributes}>${items}</div>`;
}

export interface SyncStatusOptions {
	label: string;
	state?: 'idle' | 'syncing' | 'success' | 'failed';
	id?: string;
	className?: string;
}

export function syncStatusMarkup(options: SyncStatusOptions): string {
	const attributes = markupAttributes({
		id: options.id,
		class: classNames('sync-status', options.state === 'syncing' && 'syncing', options.className),
		role: 'status',
		'aria-live': 'polite',
		'data-state': options.state ?? 'idle',
	});
	return `<span ${attributes}><span class="status-dot" aria-hidden="true"></span><span data-sync-status-label>${html(options.label)}</span></span>`;
}

export function emptyStateMarkup(message: string, options: EmptyStateOptions = {}): string {
	const className = ['empty-state', options.compact ? 'empty-state--compact' : '', options.className ?? '']
		.filter(Boolean)
		.join(' ');
	return `<div class="${html(className)}">${options.icon ? `<i data-lucide="${html(options.icon)}" aria-hidden="true"></i>` : ''}<span class="empty-state-message">${html(message)}</span>${options.description ? `<small>${html(options.description)}</small>` : ''}</div>`;
}

export function errorBannerMarkup(message: string): string {
	return `<div class="error-banner" role="alert">${html(message)}</div>`;
}
