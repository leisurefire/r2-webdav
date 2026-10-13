// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Trash2 } from 'lucide';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('../platform/desktop', () => ({ isDesktop: true, desktopInvoke: invoke }));
import { enhanceSelect, type CustomSelectHandle } from './dropdown';
import type { DesktopMenuResult } from '../platform/desktopPopupTypes';

let dropdown: CustomSelectHandle | undefined;

beforeEach(() => {
	invoke.mockReset().mockResolvedValue(null);
	vi.stubGlobal('requestAnimationFrame', () => 1);
	vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
	dropdown?.destroy();
	dropdown = undefined;
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

function select(markup: string) {
	const control = document.createElement('select');
	control.innerHTML = markup;
	document.body.append(control);
	return control;
}

async function settle() {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

it('uses a native checked menu while preserving the select and its input/change events', async () => {
	const control = select('<option value="en">English</option><option value="zh">中文</option>');
	const input = vi.fn();
	const change = vi.fn();
	control.addEventListener('input', input);
	control.addEventListener('change', change);
	dropdown = enhanceSelect(control);
	invoke.mockResolvedValue({ reason: 'action', actionId: 2 });
	dropdown.open();
	await settle();
	expect(control.value).toBe('zh');
	expect(input).toHaveBeenCalledOnce();
	expect(change).toHaveBeenCalledOnce();
	expect(invoke).toHaveBeenCalledWith(
		'desktop_popup_menu',
		expect.objectContaining({
			actionIds: [1, 2],
			focus: 'selected',
			markup: expect.stringContaining('aria-selected="true"'),
		}),
	);
	expect(document.querySelector('.custom-select-menu')?.getAttribute('data-open')).not.toBe('true');
});

it('retains provider groups, disabled choices, and per-option actions in native menus', async () => {
	const control = select(
		'<optgroup label="Provider"><option value="one">Model one</option><option disabled value="two">Model two</option></optgroup>',
	);
	const onAction = vi.fn();
	dropdown = enhanceSelect(control, {
		getActions: () => [{ id: 'delete', label: 'Delete', icon: Trash2 }],
		onAction,
	});
	invoke.mockResolvedValue({ reason: 'action', actionId: 2 });
	dropdown.open();
	await settle();
	const clone = document.createElement('div');
	clone.innerHTML = invoke.mock.calls[0][1].markup;
	expect(clone.querySelector('.custom-select-group-label')?.textContent).toBe('Provider');
	expect(clone.querySelectorAll('.custom-select-row')).toHaveLength(2);
	expect(clone.querySelector('[data-popup-action="3"]')?.hasAttribute('disabled')).toBe(true);
	expect(clone.querySelector('[data-popup-action="2"] svg')).not.toBeNull();
	expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'delete' }), control.options[0]);
});

it('does not select an option after its dropdown is destroyed', async () => {
	let resolve!: (id: DesktopMenuResult | null) => void;
	invoke.mockReturnValue(new Promise<DesktopMenuResult | null>((next) => (resolve = next)));
	const control = select('<option value="one">One</option><option value="two">Two</option>');
	dropdown = enhanceSelect(control);
	dropdown.open();
	await settle();
	dropdown.destroy();
	resolve({ reason: 'action', actionId: 2 });
	await settle();
	expect(control.value).toBe('one');
});

it('opens searchable comboboxes in the companion with the same search field and option markup', async () => {
	const control = select('<option>Model</option>');
	dropdown = enhanceSelect(control, { searchable: true });
	dropdown.open();
	await settle();
	expect(invoke).toHaveBeenCalledWith(
		'desktop_popup_menu',
		expect.objectContaining({ focus: 'search', markup: expect.stringContaining('type="search"') }),
	);
	expect(document.querySelector('.custom-select-menu')?.getAttribute('data-open')).not.toBe('true');
	expect(document.querySelector('input[type="search"]')).not.toBeNull();
});
