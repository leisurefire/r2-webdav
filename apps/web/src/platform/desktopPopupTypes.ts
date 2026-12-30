/** Presentation-only data. Business actions remain in the requesting window. */
export interface PopupAnchor {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface PopupRequestBase {
	requestId: string;
	theme: 'light' | 'dark';
	locale: 'zh' | 'en';
}

export interface MenuPopupRequest extends PopupRequestBase {
	kind: 'menu';
	markup: string;
	label: string;
	minWidth: number;
	focus: 'first' | 'last' | 'selected' | 'search';
}

export interface ConfirmPopupRequest extends PopupRequestBase {
	kind: 'confirm';
	tone: 'danger' | 'primary';
	title: string;
	message: string;
	confirmLabel: string;
	cancelLabel: string;
}

export interface InputPopupRequest extends PopupRequestBase {
	kind: 'input';
	title: string;
	label: string;
	initial: string;
	saveLabel: string;
	cancelLabel: string;
}

export type DesktopPopupRequest = MenuPopupRequest | ConfirmPopupRequest | InputPopupRequest;

export interface DesktopMenuResult {
	actionId: number | null;
	reason: 'action' | 'dismiss' | 'tab';
	backward?: boolean;
}

export type DesktopPopupResult = DesktopMenuResult | boolean | string | null;
