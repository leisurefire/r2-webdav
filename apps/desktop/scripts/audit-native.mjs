import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const target = 'x86_64-pc-windows-msvc';
const cratesIo = 'registry+https://github.com/rust-lang/crates.io-index';

export function resolvedPackages(metadata) {
	if (!metadata.resolve?.nodes?.length) throw new Error('Cargo returned no resolved dependency graph');
	const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
	const workspace = new Set(metadata.workspace_members);
	return metadata.resolve.nodes.flatMap(({ id }) => {
		const pkg = packages.get(id);
		if (!pkg) throw new Error(`Missing resolved package: ${id}`);
		if (workspace.has(id)) return [];
		if (pkg.source !== cratesIo) throw new Error(`Cannot audit non-crates.io dependency: ${id}`);
		return [{ name: pkg.name, version: pkg.version }];
	});
}

// Query the actual target graph, including build/dev dependencies, without advisory ignores.
// A network error, malformed response or incomplete page must never mean "no advisories".
export async function auditPackages(packages, fetcher = fetch) {
	if (!packages.length) throw new Error('No native dependencies to audit');
	const findings = new Set();
	for (let offset = 0; offset < packages.length; offset += 100) {
		let queries = packages.slice(offset, offset + 100).map(({ name, version }) => ({
			package: { name, ecosystem: 'crates.io' },
			version,
		}));
		const seenPages = new Set();
		while (queries.length) {
			const response = await fetcher('https://api.osv.dev/v1/querybatch', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ queries }),
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok) throw new Error(`OSV query failed: HTTP ${response.status}`);
			const { results } = await response.json();
			if (!Array.isArray(results) || results.length !== queries.length) throw new Error('Incomplete OSV response');
			queries = results.flatMap((result, index) => {
				const query = queries[index];
				const name = `${query.package.name}@${query.version}`;
				if (!result || typeof result !== 'object' || Array.isArray(result) || result.error)
					throw new Error(`Invalid OSV result for ${name}`);
				const vulns = result.vulns ?? [];
				if (!Array.isArray(vulns) || vulns.some((vuln) => typeof vuln?.id !== 'string' || !vuln.id))
					throw new Error(`Invalid OSV advisories for ${name}`);
				for (const { id } of vulns) findings.add(`${name}: ${id} (https://osv.dev/vulnerability/${id})`);
				const token = result.next_page_token;
				if (!token) return [];
				const key = `${name}:${token}`;
				if (typeof token !== 'string' || seenPages.has(key)) throw new Error(`Invalid OSV pagination for ${name}`);
				seenPages.add(key);
				return [{ ...query, page_token: token }];
			});
		}
	}
	if (findings.size) throw new Error(`Native dependency advisories:\n${[...findings].sort().join('\n')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const metadata = JSON.parse(
			execFileSync('cargo', ['metadata', '--locked', '--filter-platform', target, '--format-version', '1'], {
				cwd: fileURLToPath(new URL('../src-tauri', import.meta.url)),
				encoding: 'utf8',
				maxBuffer: 32 * 1024 * 1024,
			}),
		);
		const packages = resolvedPackages(metadata);
		await auditPackages(packages);
		console.log(`OSV: ${packages.length} resolved native packages for ${target}; no known advisories.`);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
