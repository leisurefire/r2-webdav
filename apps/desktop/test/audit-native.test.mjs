import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditPackages, resolvedPackages } from '../scripts/audit-native.mjs';

const source = 'registry+https://github.com/rust-lang/crates.io-index';
const root = { id: 'app', name: 'app', version: '1.0.0', source: null };
const tokio = { id: 'tokio', name: 'tokio', version: '1.0.0', source };
const glib = { id: 'glib', name: 'glib', version: '0.18.5', source };
const metadata = (nodes) => ({
	packages: [root, tokio, glib],
	workspace_members: [root.id],
	resolve: { nodes: nodes.map(({ id }) => ({ id })) },
});
const response = (results) => Response.json({ results });

test('uses resolved nodes rather than all-platform package metadata', () => {
	assert.deepEqual(resolvedPackages(metadata([root, tokio])), [{ name: 'tokio', version: '1.0.0' }]);
	assert.equal(resolvedPackages(metadata([root, tokio, glib])).length, 2);
	assert.throws(() => resolvedPackages({ ...metadata([]), resolve: null }), /no resolved/);
	assert.throws(() => resolvedPackages(metadata([{ id: 'missing' }])), /Missing resolved/);
	assert.throws(
		() => resolvedPackages({ ...metadata([glib]), packages: [{ ...glib, source: 'git+https://example.com' }] }),
		/non-crates.io/,
	);
});

test('a newly reachable glib advisory fails the audit without a package or advisory ignore', async () => {
	await assert.rejects(
		auditPackages(resolvedPackages(metadata([root, glib])), async (_url, options) => {
			assert.deepEqual(JSON.parse(options.body).queries, [
				{ package: { name: 'glib', ecosystem: 'crates.io' }, version: '0.18.5' },
			]);
			return response([{ vulns: [{ id: 'RUSTSEC-2024-0429' }] }]);
		}),
		/glib@0.18.5: RUSTSEC-2024-0429/,
	);
});

test('continues per-package pagination and finds advisories on later pages', async () => {
	let calls = 0;
	await assert.rejects(
		auditPackages([tokio, glib], async (_url, options) => {
			const { queries } = JSON.parse(options.body);
			if (++calls === 1) return response([{}, { next_page_token: 'page-2' }]);
			assert.equal(queries.length, 1);
			assert.equal(queries[0].package.name, 'glib');
			assert.equal(queries[0].page_token, 'page-2');
			return response([{ vulns: [{ id: 'RUSTSEC-2024-0429' }] }]);
		}),
		/RUSTSEC-2024-0429/,
	);
	assert.equal(calls, 2);
});

test('fails closed on unavailable or incomplete advisory data', async () => {
	for (const result of [
		new Response('', { status: 503 }),
		response([]),
		response([null]),
		response([{ error: 'bad' }]),
	])
		await assert.rejects(auditPackages([tokio], async () => result));
	await assert.rejects(
		auditPackages([tokio], async () => {
			throw new Error('offline');
		}),
		/offline/,
	);
	await assert.rejects(
		auditPackages([], async () => response([])),
		/No native dependencies/,
	);
	await assert.rejects(
		auditPackages([tokio], async () => response([{ next_page_token: 'repeated' }])),
		/Invalid OSV pagination/,
	);
});

test('audits every batch and accepts a complete clean response', async () => {
	let count = 0;
	await auditPackages(
		Array.from({ length: 101 }, (_, i) => ({ name: `crate-${i}`, version: '1.0.0' })),
		async (_url, options) => {
			const { queries } = JSON.parse(options.body);
			assert.ok(queries.length <= 100);
			count += queries.length;
			return response(queries.map(() => ({})));
		},
	);
	assert.equal(count, 101);
});
