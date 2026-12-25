import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureIcons } from '../scripts/generate-icons.mjs';

function fixture(t) {
	const runs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..', 'work/runs');
	fs.mkdirSync(runs, { recursive: true });
	const repository = fs.mkdtempSync(path.join(runs, 'icon-test-'));
	fs.writeFileSync(
		path.join(repository, 'manifest.json'),
		JSON.stringify({
			owner: 'icon-test',
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 14 * 86400000).toISOString(),
		}),
	);
	t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
	const input = path.join(repository, 'apps/web/src/favicon.png');
	const output = path.join(repository, 'apps/desktop/src-tauri/icons/icon.ico');
	fs.mkdirSync(path.dirname(input), { recursive: true });
	fs.writeFileSync(input, 'source');
	let calls = 0;
	const options = {
		repository,
		cliVersion: '2.12.1',
		generate(destination) {
			calls++;
			fs.mkdirSync(destination);
			fs.writeFileSync(path.join(destination, 'icon.ico'), fs.readFileSync(input));
			fs.writeFileSync(path.join(destination, '32x32.png'), 'unchanged');
		},
	};
	return { repository, input, output, options, calls: () => calls };
}

test('bootstrap and repeat generation preserve mtimes of unchanged Cargo inputs', (t) => {
	const f = fixture(t);
	fs.mkdirSync(path.dirname(f.output), { recursive: true });
	fs.writeFileSync(f.output, 'source');
	fs.utimesSync(f.output, 1000000000, 1000000000);
	const mtime = fs.statSync(f.output).mtimeMs;
	assert.deepEqual(ensureIcons(f.options), { reused: false, changed: 1 });
	assert.equal(fs.statSync(f.output).mtimeMs, mtime);
	assert.deepEqual(ensureIcons(f.options), { reused: true, changed: 0 });
	assert.equal(f.calls(), 1);
	assert.equal(fs.statSync(f.output).mtimeMs, mtime);
});

test('source and CLI changes invalidate reuse; missing and corrupt outputs are repaired', (t) => {
	const f = fixture(t);
	ensureIcons(f.options);
	fs.writeFileSync(f.input, 'new source');
	assert.equal(ensureIcons(f.options).changed, 1);
	assert.equal(fs.readFileSync(f.output, 'utf8'), 'new source');
	assert.equal(ensureIcons({ ...f.options, cliVersion: '2.13.0' }).reused, false);
	fs.writeFileSync(f.output, 'corrupt');
	assert.equal(ensureIcons(f.options).changed, 1);
	fs.unlinkSync(f.output);
	assert.equal(ensureIcons(f.options).changed, 1);
	assert.equal(f.calls(), 5);
});

test('failed generation cannot publish a valid cache or overwrite existing icons', (t) => {
	const f = fixture(t);
	ensureIcons(f.options);
	fs.writeFileSync(f.input, 'updated');
	assert.throws(
		() =>
			ensureIcons({
				...f.options,
				generate() {
					throw new Error('generator failed');
				},
			}),
		/generator failed/,
	);
	assert.equal(fs.readFileSync(f.output, 'utf8'), 'source');
	assert.equal(ensureIcons(f.options).reused, false);
});

test('linked output paths are rejected without changing the target', (t) => {
	const f = fixture(t);
	const external = path.join(f.repository, 'external');
	fs.mkdirSync(external);
	fs.writeFileSync(path.join(external, 'icon.ico'), 'preserved');
	fs.mkdirSync(path.dirname(path.dirname(f.output)), { recursive: true });
	fs.symlinkSync(external, path.dirname(f.output), 'junction');
	assert.throws(() => ensureIcons(f.options), /must not redirect/);
	assert.equal(fs.readFileSync(path.join(external, 'icon.ico'), 'utf8'), 'preserved');
});
