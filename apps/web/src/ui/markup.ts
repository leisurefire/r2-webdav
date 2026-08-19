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

export function markupAttributes(attributes: Record<string, MarkupAttributeValue> = {}): string {
	return Object.entries(attributes)
		.filter(([name, value]) => /^[a-z][\w:-]*$/i.test(name) && value != null)
		.filter(([name, value]) => value !== false || name.startsWith('aria-'))
		.map(([name, value]) => (value === true && !name.startsWith('aria-') ? name : `${name}="${html(value)}"`))
		.join(' ');
}

export interface IconButtonOptions {
	icon: string;
	label: string;
	className?: string;
	attributes?: Record<string, MarkupAttributeValue>;
}

export function iconButtonMarkup(options: IconButtonOptions): string {
	const attributes = markupAttributes({
		...options.attributes,
		type: 'button',
		class: options.className ?? 'row-action',
		title: options.label,
		'aria-label': options.label,
	});
	return `<button ${attributes}><i data-lucide="${html(options.icon)}" aria-hidden="true"></i></button>`;
}

export type ButtonTone = 'neutral' | 'primary' | 'danger';
export type ButtonType = 'button' | 'submit' | 'reset';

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
	const attributes = markupAttributes({
		...options.attributes,
		type: options.type ?? 'button',
		class: classNames('button', options.tone && options.tone !== 'neutral' ? options.tone : '', options.className),
		title: options.title,
	});
	const icon = options.icon ? `<i data-lucide="${html(options.icon)}" aria-hidden="true"></i>` : '';
	const label = `<span>${html(options.label)}</span>`;
	return `<button ${attributes}>${options.iconPosition === 'end' ? `${label}${icon}` : `${icon}${label}`}</button>`;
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
	const attributes = markupAttributes({
		type: 'button',
		class: classNames('nav-button', options.active && 'active'),
		'data-route': options.path,
		title: options.label,
		'aria-current': options.active ? 'page' : undefined,
		'data-command-id': commandId,
	});
	return `<button ${attributes}><i data-lucide="${html(options.icon)}" aria-hidden="true"></i><span>${html(options.label)}</span></button>`;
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
	const attributes = markupAttributes({
		...options.attributes,
		type: 'button',
		class: options.className,
		role: 'menuitem',
	});
	return `<button ${attributes}>${options.icon ? `<i data-lucide="${html(options.icon)}" aria-hidden="true"></i>` : ''}<span>${html(options.label)}</span>${options.trailingIcon ? `<i${options.trailingIconClassName ? ` class="${html(options.trailingIconClassName)}"` : ''} data-lucide="${html(options.trailingIcon)}" aria-hidden="true"></i>` : ''}</button>`;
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
			const itemAttributes = markupAttributes({
				...item.attributes,
				type: 'button',
				class: item.active ? 'active' : undefined,
				disabled: item.disabled,
				'aria-pressed': item.active ?? false,
			});
			return `<button ${itemAttributes}><span>${html(item.label)}</span></button>`;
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
