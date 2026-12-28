import { describe, expect, it } from 'vitest';
import {
	actionMenuMarkup,
	assistantActionButtonMarkup,
	buttonMarkup,
	classNames,
	controlButtonMarkup,
	dialogActionsMarkup,
	emptyStateMarkup,
	errorBannerMarkup,
	formFieldMarkup,
	html,
	iconButtonMarkup,
	inputMarkup,
	loadingStateMarkup,
	markupAttributes,
	menuItemMarkup,
	navigationButtonMarkup,
	optionMarkup,
	selectMarkup,
	segmentControlMarkup,
	syncStatusMarkup,
	textareaMarkup,
} from './markup';

describe('shared UI markup', () => {
	it.each([false, true])('keeps an accessible status for the activity indicator (compact: %s)', (compact) => {
		const markup = loadingStateMarkup('Files & notes', compact);
		expect(markup).toContain('role="status" aria-label="Files &amp; notes"');
		expect(markup).toContain('class="activity-indicator"');
		expect(markup).toContain('aria-hidden="true"');
		expect(markup.includes('true-loading compact')).toBe(compact);
	});

	it('preserves an attribute label unless an explicit control label replaces it', () => {
		expect(controlButtonMarkup({ content: '', attributes: { 'aria-label': 'Untitled note' } })).toContain(
			'aria-label="Untitled note"',
		);
		expect(
			controlButtonMarkup({ content: '', label: 'Delete', tone: 'danger', attributes: { 'aria-label': 'Old' } }),
		).toContain('aria-label="Delete"');
	});
	it('escapes text and attribute values', () => {
		expect(html(`<button title="'">&`)).toBe('&lt;button title=&quot;&#039;&quot;&gt;&amp;');
		expect(markupAttributes({ title: 'A&B', disabled: true, hidden: false, 'aria-pressed': false, empty: null })).toBe(
			'title="A&amp;B" disabled aria-pressed="false"',
		);
	});

	it('rejects invalid attribute names', () => {
		expect(markupAttributes({ 'data-id': '1', 'bad name': '2', '><script': '3' })).toBe('data-id="1"');
	});

	it('combines conditional component classes without leaking false values', () => {
		expect(classNames('button', false, undefined, 'primary')).toBe('button primary');
	});

	it('builds an accessible icon command', () => {
		const markup = iconButtonMarkup({
			icon: 'refresh-cw',
			label: 'Refresh & sync',
			attributes: { 'data-refresh': true, 'aria-pressed': false },
		});
		expect(markup).toContain('type="button"');
		expect(markup).toContain('title="Refresh &amp; sync"');
		expect(markup).toContain('aria-label="Refresh &amp; sync"');
		expect(markup).toContain('data-refresh');
		expect(markup).not.toContain('data-refresh="true"');
		expect(markup).toContain('aria-pressed="false"');
		expect(markup).toContain('aria-hidden="true"');
	});

	it('builds standard commands with fixed type, tone, icon, and escaped content', () => {
		const markup = buttonMarkup({
			label: 'Save & close',
			icon: 'save',
			tone: 'primary',
			type: 'submit',
			attributes: { id: 'save-command', type: 'reset', class: 'unsafe' },
		});
		expect(markup).toContain('type="submit"');
		expect(markup).toContain('class="ui-control button primary"');
		expect(markup).not.toContain('unsafe');
		expect(markup).toContain('Save &amp; close');
		expect(markup).toContain('aria-hidden="true"');
	});

	it('builds action menus with one trigger contract', () => {
		const items = menuItemMarkup({
			label: 'Delete',
			icon: 'trash-2',
			className: 'danger',
			attributes: { 'data-delete': 'note-1' },
		});
		const markup = actionMenuMarkup({ label: 'More', items, className: 'note-actions' });
		expect(markup).toContain('class="action-menu note-actions"');
		expect(markup).toContain('data-menu-toggle');
		expect(markup).not.toContain('data-menu-toggle="true"');
		expect(markup).toContain('aria-expanded="false"');
		expect(markup).toContain('role="menuitem"');
		expect(markup).toContain('data-delete="note-1"');
	});

	it('builds one shared direct assistant command for every workspace', () => {
		const markup = assistantActionButtonMarkup({
			label: 'Ask AI',
			attributes: { 'data-assistant': true, 'aria-expanded': false },
		});
		expect(markup).toContain('class="ui-control row-action assistant-action-button"');
		expect(markup).toContain('data-lucide="sparkles"');
		expect(markup).toContain('data-assistant');
		expect(markup).toContain('aria-expanded="false"');
	});

	it('marks only the current navigation command as the current page', () => {
		const active = navigationButtonMarkup({ label: 'Files', icon: 'folder', path: '/files', active: true });
		const inactive = navigationButtonMarkup({ label: 'Notes', icon: 'sticky-note', path: '/notes' });
		expect(active).toContain('class="ui-control nav-button active"');
		expect(active).toContain('aria-current="page"');
		expect(inactive).not.toContain('aria-current');
	});

	it('uses the same escaped feedback structure everywhere', () => {
		expect(emptyStateMarkup('<Empty>', { icon: 'folder', compact: true })).toBe(
			'<div class="empty-state empty-state--compact"><i data-lucide="folder" aria-hidden="true"></i><span class="empty-state-message">&lt;Empty&gt;</span></div>',
		);
		expect(errorBannerMarkup('<Failed>')).toBe('<div class="error-banner" role="alert">&lt;Failed&gt;</div>');
	});

	it('builds shared fields, dialog actions, segments, and sync status', () => {
		expect(
			formFieldMarkup({
				label: 'Name & title',
				controlId: 'name',
				control: '<input class="input" id="name">',
				description: 'Required',
			}),
		).toContain('<label for="name">Name &amp; title</label>');
		expect(dialogActionsMarkup([buttonMarkup({ label: 'Cancel' })])).toContain('class="dialog-actions"');
		const segments = segmentControlMarkup({
			label: 'View',
			compact: true,
			items: [
				{ label: 'Month', active: true, attributes: { 'data-view': 'month' } },
				{ label: 'Week', attributes: { 'data-view': 'week' } },
			],
		});
		expect(segments).toContain('class="segment-control compact"');
		expect(segments).toContain('aria-label="View"');
		expect(segments).toContain('aria-pressed="true"');
		expect(segments).toContain('data-view="month"');
		expect(syncStatusMarkup({ label: 'Syncing…', state: 'syncing', id: 'sync' })).toContain(
			'class="sync-status syncing"',
		);
	});

	it('keeps domain commands and every native form control inside the Light DOM contract', () => {
		const domainCommand = controlButtonMarkup({
			content: '<span>31</span>',
			className: 'mini-day today',
			attributes: { 'data-mini-day': '2026-08-31', class: 'unsafe', type: 'submit' },
		});
		expect(domainCommand).toContain('type="button"');
		expect(domainCommand).toContain('class="ui-control mini-day today"');
		expect(domainCommand).not.toContain('unsafe');

		const input = inputMarkup({
			type: 'search',
			className: 'input',
			value: 'A&B',
			attributes: { id: 'query', required: true, class: 'unsafe' },
		});
		expect(input).toContain('class="ui-input input"');
		expect(input).toContain('value="A&amp;B"');
		expect(input).toContain('required');
		expect(input).not.toContain('unsafe');

		const options = optionMarkup({ label: '<English>', value: 'en', selected: true });
		expect(selectMarkup({ options, className: 'input', attributes: { id: 'locale' } })).toContain(
			'<option value="en" selected>&lt;English&gt;</option>',
		);
		expect(textareaMarkup({ value: '<draft>', attributes: { rows: 3 } })).toBe(
			'<textarea rows="3" class="ui-input">&lt;draft&gt;</textarea>',
		);
	});
});
