import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const executablePath =
	process.env.CHROME_PATH ||
	[
		'/usr/bin/google-chrome',
		'/usr/bin/chromium',
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]
			.filter(Boolean)
			.flatMap((root) => [
				resolve(root, 'Google/Chrome/Application/chrome.exe'),
				resolve(root, 'Microsoft/Edge/Application/msedge.exe'),
			]),
	].find((path) => existsSync(path));
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];
const output = process.env.I18N_SCREENSHOTS;

async function checkLayout(page, name, selectors) {
	await page.evaluate(async () => {
		await document.fonts.ready;
		await new Promise(requestAnimationFrame);
	});
	const problems = await page.evaluate((selectors) => {
		const result = [];
		if (document.documentElement.scrollWidth > innerWidth + 1) result.push('page overflow');
		for (const el of document.querySelectorAll(selectors)) {
			const r = el.getBoundingClientRect();
			if (!r.height || el.closest('[hidden]')) continue;
			const label = el.className + ' ' + el.textContent.trim().slice(0, 30);
			if (!r.width || r.left < -1 || r.right > innerWidth + 1) result.push('offscreen ' + label);
			if (el.scrollWidth > el.clientWidth + 1)
				result.push('overflow ' + label + ' ' + el.scrollWidth + '/' + el.clientWidth);
			if (el.matches('.sidebar-context-title') && r.height > parseFloat(getComputedStyle(el).fontSize) * 2)
				result.push('wrapped ' + label);
		}
		return result;
	}, selectors);
	if (output) await page.screenshot({ path: resolve(output, name + '.png') });
	errors.push(...problems.map((issue) => name + ' ' + issue));
}

async function checkFileMenu(page, tag) {
	const card = page.locator('.file-card').last();
	const toggle = card.locator('[data-menu-toggle]');
	const panel = card.locator('[data-menu-popover]');
	await toggle.scrollIntoViewIfNeeded();
	await toggle.press('ArrowUp');
	await panel.waitFor({ state: 'visible' });
	await checkLayout(page, tag + '-file-menu', '.file-card .action-menu.open [data-menu-popover]');
	assert(
		await panel.evaluate((el) => {
			const rect = el.getBoundingClientRect();
			return (
				rect.top >= 0 &&
				rect.bottom <= innerHeight &&
				el.contains(document.activeElement) &&
				el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 8))
			);
		}),
		tag + ' last menu action should be reachable',
	);
	await page.keyboard.press('Escape');
	await panel.waitFor({ state: 'hidden' });
	assert(await toggle.evaluate((el) => el === document.activeElement));
	await toggle.click();
	await card.locator('[data-file-move]').click();
	await page.click('[data-destination-cancel]');
	await page.waitForFunction(() => document.activeElement?.matches('.file-card [data-menu-toggle]'));
	assert(await toggle.evaluate((el) => el === document.activeElement));
}

async function run(base, language, pseudo) {
	const tag = pseudo ? 'pseudo' : language;
	const touch = language === 'zh-CN' || pseudo;
	const page = await browser.newPage({
		locale: language,
		colorScheme: language === 'zh-CN' ? 'dark' : 'light',
		reducedMotion: 'reduce',
		hasTouch: touch,
		viewport: { width: 320, height: 780 },
	});
	page.on('pageerror', (error) => errors.push(tag + ' ' + error.message));
	page.setDefaultTimeout(12000);
	await page.route('**/api/v1/**', (r) => r.abort());
	await page.goto(base + 'login');
	await page.waitForSelector('#test-account-enter');
	assert.equal(await page.locator('html').getAttribute('lang'), language === 'zh-CN' ? 'zh-CN' : 'en');
	assert.equal((await page.locator('#login-submit').innerText()).includes('⟦'), pseudo);
	await checkLayout(
		page,
		tag + '-login',
		'.login-page,.login-panel,#login-submit,#test-account-enter,#language-toggle',
	);
	if (!pseudo) {
		const expected = language === 'zh-CN' ? 'en' : 'zh-CN';
		await page.click('#language-toggle');
		await page.reload();
		await page.waitForSelector('#language-toggle');
		assert.equal(await page.locator('html').getAttribute('lang'), expected);
		await page.click('#language-toggle');
	}
	await page.click('#test-account-enter');
	await page.waitForSelector('.app-shell[data-page="files"]');
	await page.click('#mobile-account-toggle');
	await page.click('#account-popover [data-settings-open]');
	await page.click('[data-settings-tab="about"]');
	await page.waitForFunction(() => {
		const el = document.querySelector('[data-settings-tab="about"]');
		return el.getBoundingClientRect().right <= innerWidth;
	});
	await checkLayout(
		page,
		tag + '-settings',
		'.settings-dialog, [data-settings-tab], .settings-dialog h2, .settings-dialog p',
	);
	assert(
		await page.locator('[data-settings-tab]').evaluateAll(
			(buttons) =>
				buttons.length === 6 &&
				buttons.every((button) => {
					const rect = button.getBoundingClientRect();
					return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
				}),
		),
		tag + ' all six settings tabs should be visible',
	);
	await page.click('[data-settings-close]');
	const filename = 'a'.repeat(180) + '.txt';
	const url = 'https://example.org/' + 'b'.repeat(240);
	await page.evaluate(
		({ filename, url }) => {
			const key = 'r2_local_test_data_v1';
			const data = JSON.parse(localStorage.getItem(key));
			data.files[0].path = filename;
			for (let i = 1; i <= 25; i++)
				data.files.push({ ...data.files[0], path: 'Folder ' + i, type: 'directory', content: '', contentType: '' });
			data.notes[0].content = url;
			localStorage.setItem(key, JSON.stringify(data));
		},
		{ filename, url },
	);
	await page.reload();
	await page.waitForSelector('.file-card-open[title="' + filename + '"]');
	await checkFileMenu(page, tag);
	await page.setViewportSize({ width: 1120, height: 780 });
	await checkFileMenu(page, tag + '-wide');
	await checkLayout(
		page,
		tag + '-files',
		'.file-card-open,.sidebar-context-title,.sidebar-context-tools,.sidebar .nav,.sidebar .nav-button',
	);
	for (const route of ['calendar', 'links', 'notes']) {
		await page.click('[data-route="/' + route + '"]');
		await page.waitForSelector('.app-shell[data-page="' + route + '"] .sidebar-context-title');
		await checkLayout(
			page,
			tag + '-' + route,
			'.sidebar-context-title,.sidebar-context-tools,.sidebar-context-tools button,.brand-full,.sidebar .nav,.sidebar .nav-button',
		);
	}
	await page.waitForSelector('.cm-content');
	await page.evaluate(() => (document.documentElement.dataset.desktop = 'true'));
	await page.setViewportSize({ width: 880, height: 780 });
	await checkLayout(
		page,
		tag + '-narrow',
		'.sidebar-context-title,.sidebar-context-tools,.brand-full,.sidebar .nav,.sidebar .nav-button',
	);
	const tabs = page.locator('.sidebar .nav-button');
	assert.equal(await tabs.count(), 4);
	if (!pseudo) {
		assert(
			await tabs
				.locator('span')
				.evaluateAll(
					(labels) =>
						labels.length === 4 &&
						labels.every((label) => label.clientWidth > 0 && label.scrollWidth <= label.clientWidth),
				),
			tag + ' navigation labels',
		);
	}
	await page.click('#sidebar-toggle');
	assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'false');
	await checkLayout(page, tag + '-collapsed', '.sidebar .nav-button, .sidebar .sidebar-context-tools .row-action');
	assert(
		await tabs.evaluateAll((buttons) =>
			buttons.every((button) => {
				const rect = button.getBoundingClientRect();
				return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
			}),
		),
		tag + ' collapsed navigation',
	);
	await page.click('.sidebar [data-notes-search-toggle]');
	await page.waitForSelector('.notes-search-dropdown');
	assert(
		await page.locator('.notes-search-dropdown [data-notes-search]').evaluate((el) => el === document.activeElement),
		tag + ' search focus',
	);
	await page.keyboard.press('Escape');
	await page.waitForSelector('.notes-search-dropdown', { state: 'detached' });
	assert(
		await page.locator('.sidebar [data-notes-search-toggle]').evaluate((el) => el === document.activeElement),
		tag + ' search trigger focus',
	);
	await page.click('#sidebar-toggle');
	assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'), 'true');
	for (const forcedColors of ['none', 'active']) {
		await page.emulateMedia({ forcedColors });
		await page.locator('#brand-menu-toggle').focus();
		assert.equal(await page.locator('.sidebar .nav-button[aria-current="page"]').count(), 1);
		await page.waitForFunction((forced) => {
			const logo = getComputedStyle(document.querySelector('.shell-brand-logo'));
			if (forced) {
				return (
					logo.maskImage.includes('/truespace.svg') &&
					logo.backgroundColor === getComputedStyle(document.querySelector('.brand-full')).color
				);
			}
			return logo.backgroundImage.includes('/truespace.svg') && logo.maskImage === 'none' && logo.filter === 'none';
		}, forcedColors === 'active');
		assert.equal(await page.evaluate(() => document.activeElement.id), 'brand-menu-toggle', tag + ' ' + forcedColors);
	}
	await page.emulateMedia({ forcedColors: 'none' });
	await page.evaluate(() => delete document.documentElement.dataset.desktop);
	await page.setViewportSize({ width: 320, height: 780 });
	await page.waitForSelector('.note-mobile-edit-tools button');
	assert.equal(await page.locator('.note-mobile-edit-tools button:visible').count(), 6);
	if (!pseudo) {
		const rows = await page
			.locator('.note-mobile-edit-tools button')
			.evaluateAll((buttons) => new Set(buttons.map((b) => b.offsetTop)).size);
		assert.equal(rows, 1, tag + ' toolbar should fit one line');
	}
	await page.waitForSelector('.cm-content');
	assert((await page.locator('.cm-content').first().textContent()).includes(url));
	await checkLayout(
		page,
		tag + '-editor',
		'.note-mobile-edit-tools,.note-mobile-edit-tools button,.notes-layout,.cm-editor',
	);
	const noteUrl = page.url();
	assert.match(new URL(noteUrl).pathname, /^\/notes\/[a-f0-9-]+$/i);
	const depth = await page.evaluate(() => history.length);
	await page.reload();
	await page.waitForSelector('#note-dialog[open] .cm-content');
	assert.equal(await page.evaluate(() => history.length), depth);
	await page.click('[data-note-close]:visible');
	await page.waitForURL(base + 'notes');
	await page.waitForSelector('[data-note-card-id]:visible');
	await page.goForward();
	await page.waitForURL(noteUrl);
	await page.waitForSelector('#note-dialog[open] .cm-content');
	assert((await page.locator('#note-dialog .cm-content').textContent()).includes(url));
	await page.close();
	console.log(tag + ' layout checked');
}
try {
	for (const mode of ['development', 'pseudo']) {
		const server = await createServer({ mode, server: { port: 0, host: '127.0.0.1' }, logLevel: 'error' });
		try {
			await server.listen();
			for (const language of mode === 'pseudo' ? ['en-GB'] : ['en-US', 'zh-CN'])
				await run(server.resolvedUrls.local[0], language, mode === 'pseudo');
		} finally {
			await server.close();
		}
	}
	assert.deepEqual(errors, []);
} finally {
	await browser.close();
}
