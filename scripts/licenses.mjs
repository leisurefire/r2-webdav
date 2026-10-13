import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n');
const json = (path) => JSON.parse(read(path));
const hash = (path) => createHash('sha256').update(read(path)).digest('hex');
const snapshotPath = 'third-party/snapshot.json';
const snapshot = existsSync(join(root, snapshotPath)) ? json(snapshotPath) : {};
const native = process.argv.includes('--native');
const check = process.argv.includes('--check');
const npmInputs = [
	'package-lock.json',
	'package.json',
	'third-party/npm-overrides.json',
	...['apps', 'packages'].flatMap((dir) =>
		readdirSync(join(root, dir))
			.map((name) => `${dir}/${name}/package.json`)
			.filter((path) => existsSync(join(root, path))),
	),
];
const nativeInputs = [
	'apps/desktop/src-tauri/Cargo.toml',
	'apps/desktop/src-tauri/Cargo.lock',
	'third-party/native-overrides.json',
];
const referenceInputs = readdirSync(join(root, 'third-party/upstream'))
	.sort()
	.map((name) => `third-party/upstream/${name}`);
const inputsFor = (kind) => (kind === 'npm' ? npmInputs : kind === 'native' ? nativeInputs : referenceInputs);

function record(kind, text, count) {
	const output = `third-party/${kind}-licenses.txt`;
	writeFileSync(join(root, output), text);
	snapshot[kind] = {
		count,
		inputs: Object.fromEntries(inputsFor(kind).map((path) => [path, hash(path)])),
		output,
		sha256: hash(output),
	};
}

// Keep original notices, including bundled subcomponents and license directories.
function licenseFiles(dir, prefix = '') {
	return readdirSync(dir, { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name, 'en'))
		.flatMap((entry) => {
			if (entry.isSymbolicLink() || ['node_modules', '.git', 'target'].includes(entry.name)) return [];
			const path = join(dir, entry.name);
			const name = `${prefix}${entry.name}`;
			if (entry.isDirectory()) return licenseFiles(path, `${name}/`);
			return /^(licen[cs]e|copying|copyright|notice|ofl)([.\-_]|$)/i.test(entry.name) || /(^|\/)licenses?\//i.test(name)
				? [name]
				: [];
		});
}

function section(name, license, source, texts) {
	if (!license || !texts.length || texts.some(([, text]) => !text.trim()))
		throw new Error(`Missing license text: ${name}`);
	return `\n${'='.repeat(78)}\n${name}\nLicense: ${license}\nSource: ${source}\n${texts.map(([file, text]) => `\n--- ${file} ---\n${text.trim()}\n`).join('')}`;
}

if (check) {
	for (const kind of ['npm', 'native', 'references']) {
		const entry = snapshot[kind];
		if (
			!entry ||
			JSON.stringify(Object.keys(entry.inputs).sort()) !== JSON.stringify(inputsFor(kind).sort()) ||
			Object.entries(entry.inputs).some(([path, digest]) => hash(path) !== digest) ||
			hash(entry.output) !== entry.sha256
		) {
			throw new Error(`${kind} notices are stale; run npm run licenses:generate${kind === 'native' ? ':native' : ''}`);
		}
	}
	console.log('Third-party notices match their locked inputs and saved text.');
} else {
	if (native) {
		const metadata = JSON.parse(
			execFileSync(
				'cargo',
				['metadata', '--locked', '--offline', '--filter-platform', 'x86_64-pc-windows-msvc', '--format-version', '1'],
				{
					cwd: join(root, 'apps/desktop/src-tauri'),
					encoding: 'utf8',
					maxBuffer: 32 * 1024 * 1024,
				},
			),
		);
		const resolved = new Set(metadata.resolve.nodes.map((node) => node.id));
		const packages = metadata.packages
			.filter((pkg) => pkg.source && resolved.has(pkg.id))
			.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'));
		const overrides = json('third-party/native-overrides.json');
		let text =
			'TrueSpace — Windows native dependency notices\nResolved Windows x64 Cargo graph, including build dependencies.\nLicense expressions retain upstream choices; they do not license TrueSpace itself.\nSources for MPL-covered crates are available at the versioned crate links below.\n\n';
		for (const pkg of packages) {
			const dir = dirname(pkg.manifest_path);
			const files = new Set(licenseFiles(dir));
			if (pkg.license_file) files.add(relative(dir, pkg.license_file));
			const texts = [...files].map((file) => [file, read(join(dir, file))]);
			for (const file of overrides[`${pkg.name}@${pkg.version}`] ?? [])
				texts.push([file, read(`third-party/upstream/${file}`)]);
			text += section(
				`${pkg.name}@${pkg.version}`,
				pkg.license,
				`https://crates.io/crates/${pkg.name}/${pkg.version}\nRepository: ${pkg.repository ?? '(not declared)'}`,
				texts,
			);
		}
		record('native', text, packages.length);
	} else {
		const lock = json('package-lock.json').packages;
		const selected = new Set(
			Object.keys(lock).filter((path) => path.includes('node_modules/') && !lock[path].dev && !lock[path].link),
		);
		// VitePress and Vue are dev dependencies but ship code/fonts in the docs.
		// Include their regular dependency closure, excluding optional platform tooling.
		function visit(name, from = '') {
			let dir = from;
			while (true) {
				const path = `${dir ? `${dir}/` : ''}node_modules/${name}`;
				if (lock[path]) {
					if (selected.has(path)) return;
					selected.add(path);
					for (const child of Object.keys(lock[path].dependencies ?? {})) visit(child, path);
					return;
				}
				if (!dir) throw new Error(`Missing locked dependency: ${name}`);
				dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
			}
		}
		visit('vitepress', 'apps/site');
		visit('vue', 'apps/site');
		const sections = new Map();
		const overrides = json('third-party/npm-overrides.json');
		for (const path of selected) {
			const pkg = json(`${path}/package.json`);
			if (pkg.version !== lock[path].version) throw new Error(`Run npm ci: ${path} differs from the lockfile`);
			const name = `${pkg.name}@${pkg.version}`;
			const texts = licenseFiles(join(root, path)).map((file) => [file, read(`${path}/${file}`)]);
			for (const file of overrides[name] ?? []) texts.push([file, read(`third-party/upstream/${file}`)]);
			sections.set(
				name,
				section(
					name,
					pkg.license ?? lock[path].license,
					`https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}\nRepository: ${typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '(not declared)')}`,
					texts,
				),
			);
		}
		record(
			'npm',
			'TrueSpace — JavaScript dependency notices\nLocked production dependencies (including transitive packages), plus VitePress/Vue regular dependencies.\nOptional platform-specific documentation build tools and unrelated test/build tools are excluded.\nThis is a dependency inventory, not a claim that every package is included in every shipped bundle.\nOriginal license expressions and notices follow; they do not license TrueSpace itself.\nMPL-covered sources: https://www.npmjs.com/package/ical.js/v/2.2.1 and versioned package links below.\n' +
				[...sections]
					.sort(([a], [b]) => a.localeCompare(b, 'en'))
					.map(([, text]) => text)
					.join(''),
			sections.size,
		);
	}
	const sources = json('third-party/upstream/sources.json');
	record(
		'references',
		'TrueSpace — referenced projects, copied artwork and font notices\nSee THIRD_PARTY_NOTICES.md for scope and provenance.\nThese terms apply to the respective third-party material, not automatically to TrueSpace as a whole.\n' +
			sources
				.map(
					({ file, url, note }) =>
						`\n${'='.repeat(78)}\n${file}\nSource: ${url}\n${note ? `${note}\n` : ''}\n${read(`third-party/upstream/${file}`).trim()}\n`,
				)
				.join(''),
		sources.length,
	);
	writeFileSync(join(root, snapshotPath), JSON.stringify(snapshot, null, '\t') + '\n');
	console.log(`Updated ${native ? 'native' : 'npm'} and reference notices.`);
}
