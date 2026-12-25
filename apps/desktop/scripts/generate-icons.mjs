import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function files(directory, prefix = '') {
	if (!fs.existsSync(directory)) return {};
	if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())
		throw new Error(`Unsafe icon directory: ${directory}`);
	const result = {};
	for (const entry of fs
		.readdirSync(directory, { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
		const relative = prefix + entry.name;
		if (entry.isSymbolicLink()) throw new Error(`Linked icon output: ${relative}`);
		if (entry.isDirectory()) Object.assign(result, files(path.join(directory, entry.name), `${relative}/`));
		else if (entry.isFile()) result[relative] = hash(fs.readFileSync(path.join(directory, entry.name)));
		else throw new Error(`Unexpected icon output: ${relative}`);
	}
	return result;
}

function realDirectory(directory) {
	let ancestor = path.resolve(directory);
	while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
	if (fs.realpathSync.native(ancestor).toLowerCase() !== ancestor.toLowerCase())
		throw new Error(`Icon path must not redirect: ${directory}`);
	fs.mkdirSync(directory, { recursive: true });
	if (fs.realpathSync.native(directory).toLowerCase() !== path.resolve(directory).toLowerCase())
		throw new Error(`Icon path must not redirect: ${directory}`);
}

export function ensureIcons({ repository, cliVersion, generate }) {
	const input = path.join(repository, 'apps/web/src/favicon.png');
	const output = path.join(repository, 'apps/desktop/src-tauri/icons');
	const cache = path.join(repository, '.cache/desktop-icons.json');
	realDirectory(path.dirname(cache));
	realDirectory(output);
	if (fs.existsSync(cache) && fs.lstatSync(cache).isSymbolicLink()) throw new Error('Icon cache must not be a link');
	const fingerprint = hash(JSON.stringify({ schema: 1, cliVersion, source: hash(fs.readFileSync(input)) }));
	let previous;
	try {
		previous = JSON.parse(fs.readFileSync(cache, 'utf8'));
	} catch (error) {
		if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
	}
	if (
		previous?.fingerprint === fingerprint &&
		previous.outputs?.['icon.ico'] &&
		JSON.stringify(previous.outputs) === JSON.stringify(files(output))
	)
		return { reused: true, changed: 0 };

	// Generate away from Cargo's watched inputs, then copy only changed bytes.
	const runs = path.join(repository, 'work/runs');
	realDirectory(runs);
	const run = path.join(runs, `${new Date().toISOString().replaceAll(/[:.]/g, '-')}-icons-${randomUUID()}`);
	fs.mkdirSync(run);
	fs.writeFileSync(
		path.join(run, 'manifest.json'),
		JSON.stringify({
			owner: 'desktop-icons',
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 14 * 86400000).toISOString(),
		}),
	);
	const generated = path.join(run, 'icons');
	let changed = 0;
	try {
		generate(generated);
		const generatedFiles = files(generated);
		if (!generatedFiles['icon.ico']) throw new Error('Icon generator did not produce icon.ico');
		const existingFiles = files(output);
		for (const [relative, digest] of Object.entries(generatedFiles)) {
			if (existingFiles[relative] === digest) continue;
			const destination = path.join(output, relative);
			realDirectory(path.dirname(destination));
			fs.copyFileSync(path.join(generated, relative), destination);
			changed++;
		}
		fs.writeFileSync(cache, JSON.stringify({ fingerprint, outputs: files(output) }, null, 2));
	} finally {
		if (fs.realpathSync.native(run).toLowerCase() !== run.toLowerCase())
			throw new Error('Icon staging directory redirected during generation');
		fs.rmSync(run, { recursive: true, force: true });
	}
	return { reused: false, changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const require = createRequire(import.meta.url);
	const cli = require.resolve('@tauri-apps/cli/tauri.js');
	const cliVersion = require('@tauri-apps/cli/package.json').version;
	const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
	const result = ensureIcons({
		repository,
		cliVersion,
		generate(destination) {
			const result = spawnSync(
				process.execPath,
				[cli, 'icon', path.join(repository, 'apps/web/src/favicon.png'), '--output', destination],
				{ stdio: 'inherit', windowsHide: true },
			);
			if (result.error) throw result.error;
			if (result.status !== 0) throw new Error(`Tauri icon generation failed (${result.status})`);
		},
	});
	console.log(result.reused ? 'Reused verified desktop icons.' : `Updated ${result.changed} desktop icon files.`);
}
