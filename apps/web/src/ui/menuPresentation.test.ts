// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { visibleMenuItems } from './menuInteractions';

afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.removeAttribute('data-desktop-popup');
});

function stylesheet(path: string): HTMLStyleElement {
	const style = document.createElement('style');
	style.textContent = readFileSync(`src/${path}`, 'utf8');
	document.body.append(style);
	return style;
}

it('keeps captured desktop actions visible under compact media rules without exposing hidden actions', () => {
	const base = stylesheet('styles.css');
	// jsdom does not evaluate viewport media queries. Activate the actual <=760px rules
	// that every companion menu (maximum width 572px) encounters in WebView2.
	const compact = document.createElement('style');
	compact.textContent = [...base.sheet!.cssRules]
		.filter((rule) => rule instanceof CSSMediaRule && rule.conditionText.startsWith('(max-width: 760px)'))
		.flatMap((rule) => [...(rule as CSSMediaRule).cssRules].map((child) => child.cssText))
		.join('\n');
	document.body.append(compact);
	stylesheet('styles/desktopPopup.css');
	document.documentElement.dataset.desktopPopup = 'true';
	const menu = document.createElement('div');
	menu.className = 'action-menu-popover desktop-popup-menu';
	menu.innerHTML = `
		<button class="desktop-only-action" role="menuitemcheckbox" data-popup-action="1">Full width</button>
		<button class="desktop-only-action" role="menuitem" data-popup-action="2" hidden>Hidden</button>
		<button class="desktop-only-action" role="menuitem" data-popup-action="3" aria-hidden="true">ARIA hidden</button>
		<div hidden><button class="desktop-only-action" role="menuitem" data-popup-action="4">Hidden parent</button></div>
		<button class="desktop-only-action" role="menuitem">Not captured</button>`;
	document.body.append(menu);
	expect(getComputedStyle(menu.firstElementChild!).display).toBe('flex');
	expect(visibleMenuItems(menu).map((item) => item.textContent)).toEqual(['Full width']);
	expect(getComputedStyle(menu.querySelector('[hidden]')!).display).toBe('none');
	expect(getComputedStyle(menu.lastElementChild!).display).toBe('none');
});

it('preserves font card borders and selection treatment against the shared menu row rules', () => {
	stylesheet('styles.css');
	stylesheet('styles/components.css');
	stylesheet('styles/notes.css');
	stylesheet('ui/menuPresentation.css');
	const menu = document.createElement('div');
	menu.className = 'action-menu-popover';
	menu.innerHTML = `<div class="note-font-card">
		<button class="note-font-choice selected" role="menuitemradio" aria-checked="true">Serif</button>
		<button class="note-font-choice" role="menuitemradio" aria-checked="false">Sans serif</button>
	</div>`;
	document.body.append(menu);
	const buttons = [...menu.querySelectorAll('button')];
	for (const button of buttons) {
		const style = getComputedStyle(button);
		expect(style.borderWidth).toBe('1px');
		expect(style.borderStyle).toBe('solid');
		expect(style.padding).toBe('8px 6px');
	}
	expect(getComputedStyle(buttons[0]).boxShadow).toContain('inset');
	buttons[0].classList.remove('selected');
	buttons[0].setAttribute('aria-checked', 'false');
	buttons[1].classList.add('selected');
	buttons[1].setAttribute('aria-checked', 'true');
	expect(getComputedStyle(buttons[1]).boxShadow).toContain('inset');
	expect(getComputedStyle(buttons[0]).boxShadow).not.toContain('inset');
});
