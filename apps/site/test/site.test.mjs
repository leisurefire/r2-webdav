import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { describe, it } from 'node:test';
import { normalizeBase, resolveAppUrl } from '../apps/site/assets/site-shell.js';
import { getDocsBase, getMainHome, normalizeSiteBase } from '../scripts/site-base.mjs';
import { createAppServer, resolveFile } from '../scripts/serve-site.mjs';

function rawRequest(server, path, method = 'GET', body, agent = false) {
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Server is not listening on TCP');
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : Buffer.from(body);
		const req = request(
			{
				host: '127.0.0.1',
				port: address.port,
				path,
				method,
				agent,
				headers: payload ? { 'Content-Length': payload.byteLength } : undefined,
			},
			(res) => {
				const chunks = [];
				res.on('data', (chunk) => chunks.push(chunk));
				res.on('end', () =>
					resolve({ body: Buffer.concat(chunks).toString('utf8'), headers: res.headers, status: res.statusCode }),
				);
			},
		);
		req.on('error', reject);
		req.end(payload);
	});
}

describe('site base normalization', () => {
	it('normalizes valid root and project-page bases', () => {
		assert.equal(normalizeSiteBase(undefined), '');
		assert.equal(normalizeSiteBase('/'), '');
		assert.equal(normalizeSiteBase('project/'), '/project');
		assert.equal(normalizeSiteBase('/owner/repo///'), '/owner/repo');
	});

	it('rejects traversal, query, fragment, and encoded separators', () => {
		for (const value of ['../repo', '/a/../b', '/a/./b', '/a?x=1', '/a#fragment', '/a%2fb', 'C:\\temp']) {
			assert.throws(() => normalizeSiteBase(value), /Invalid SITE_BASE/);
		}
	});

	it('falls back instead of interpolating unsafe custom-element bases', () => {
		assert.equal(normalizeBase('/project', '/'), '/project/');
		assert.equal(normalizeBase('/project"><img src=x>', '/safe'), '/safe/');
		assert.equal(normalizeBase('/a/../b', '/safe'), '/safe/');
	});

	it('derives docs and home paths from SITE_BASE', () => {
		const previous = process.env.SITE_BASE;
		try {
			process.env.SITE_BASE = '/project';
			assert.equal(getDocsBase(), '/project/docs/');
			assert.equal(getMainHome(), '/project/');
		} finally {
			if (previous === undefined) delete process.env.SITE_BASE;
			else process.env.SITE_BASE = previous;
		}
	});

	it('resolves safe deployment-aware application links', () => {
		assert.equal(resolveAppUrl('', '/', 'https://site.example'), '/files');
		assert.equal(resolveAppUrl('', '/about/', 'https://site.example'), '/files');
		assert.equal(resolveAppUrl('', '/r2-webdav/', 'https://site.example'), null);
		assert.equal(
			resolveAppUrl('/workspace/files?tab=recent', '/r2-webdav/', 'https://site.example'),
			'/workspace/files?tab=recent',
		);
		assert.equal(
			resolveAppUrl('https://cloud.example/files', '/r2-webdav/', 'https://site.example'),
			'https://cloud.example/files',
		);
		assert.equal(resolveAppUrl('javascript:alert(1)', '/', 'https://site.example'), null);
		assert.equal(resolveAppUrl('https://user:secret@cloud.example/files', '/', 'https://site.example'), null);
	});
});

describe('development static server', () => {
	it('contains decoded paths within the static root', async () => {
		const index = await resolveFile('/index.html');
		try {
			assert.match(index?.path ?? '', /apps[\\/]site[\\/]apps[\\/]site[\\/]index\.html$/);
			assert.ok((index?.size ?? 0) > 0);
			assert.equal((await index?.handle.stat())?.size, index?.size);
		} finally {
			await index?.handle.close();
		}
		assert.equal(await resolveFile('/%00'), null);
		assert.equal(await resolveFile('/..%2f..%2fpackage.json'), null);
		assert.equal(await resolveFile('/404.html'), null);
	});

	it('serves GET/HEAD/404/405 responses with consistent security headers', async () => {
		const server = createAppServer();
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		try {
			const page = await rawRequest(server, '/');
			assert.equal(page.status, 200);
			assert.match(page.body, /<title>TrueSpace/);
			assert.equal(page.headers['x-content-type-options'], 'nosniff');

			const head = await rawRequest(server, '/', 'HEAD');
			assert.equal(head.status, 200);
			assert.equal(head.body, '');

			const missing = await rawRequest(server, '/%00');
			assert.equal(missing.status, 404);
			assert.doesNotMatch(missing.body, /__SITE_(?:HOME|ASSETS)__/);
			assert.match(missing.body, /<body class="not-found-page">/);
			assert.match(missing.body, /class="btn btn-primary"/);
			assert.equal(missing.headers['content-security-policy']?.includes("object-src 'none'"), true);

			const method = await rawRequest(server, '/', 'POST');
			assert.equal(method.status, 405);
			assert.equal(method.headers.allow, 'GET, HEAD');
			assert.equal(method.headers['x-content-type-options'], 'nosniff');
		} finally {
			server.close();
			await once(server, 'close');
		}
	});

	it('drains unsupported-method request bodies before reusing a connection', async () => {
		const server = createAppServer();
		const keepAliveAgent = new Agent({ keepAlive: true });
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		try {
			let drained;
			server.prependOnceListener('request', (incoming) => {
				drained = once(incoming, 'end');
			});
			const response = await rawRequest(server, '/', 'POST', 'ignored request body', keepAliveAgent);
			assert.equal(response.status, 405);
			assert.ok(drained);
			await drained;
			assert.equal((await rawRequest(server, '/', 'HEAD', undefined, keepAliveAgent)).status, 200);
		} finally {
			keepAliveAgent.destroy();
			server.close();
			await once(server, 'close');
		}
	});
});
