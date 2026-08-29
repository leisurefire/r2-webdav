/**
 * 主站静态文件服务器（零依赖，仅本地开发用）。
 * - 始终按「根路径」服务 apps/site（与 npm run build 一致，与 build:gh 的子路径分离）
 * - 目录自动补 index.html，扩展名可省略（clean URL）
 * - 未命中时统一返回站点根目录 404.html（状态码 404）
 * - 404 优先从 404.template.html 按根路径渲染，避免上次 build:gh 残留子路径
 * - 默认端口 4321；被占用时自动尝试后续端口
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../apps/site', import.meta.url));
const realRoot = realpathSync(root);
const configuredPort = Number(process.env.PORT ?? 4321);
const preferredPort =
	Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65515 ? configuredPort : 4321;
const notFoundPage = join(root, '404.html');
const notFoundTemplate = join(root, '404.template.html');
const securityHeaders = {
	'Content-Security-Policy':
		"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
	'Cross-Origin-Resource-Policy': 'same-origin',
	'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
	'Referrer-Policy': 'no-referrer',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
};

const mime = {
	'.avif': 'image/avif',
	'.css': 'text/css; charset=utf-8',
	'.gif': 'image/gif',
	'.html': 'text/html; charset=utf-8',
	'.ico': 'image/x-icon',
	'.jpeg': 'image/jpeg',
	'.jpg': 'image/jpeg',
	'.js': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain; charset=utf-8',
	'.wasm': 'application/wasm',
	'.webm': 'video/webm',
	'.webmanifest': 'application/manifest+json; charset=utf-8',
	'.webp': 'image/webp',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.yaml': 'text/yaml; charset=utf-8',
	'.yml': 'text/yaml; charset=utf-8',
};

function renderRootNotFound() {
	if (existsSync(notFoundTemplate)) {
		return readFileSync(notFoundTemplate, 'utf8')
			.replaceAll('__SITE_HOME__', '/')
			.replaceAll('__SITE_ASSETS__', '/assets');
	}
	if (existsSync(notFoundPage)) return readFileSync(notFoundPage, 'utf8');
	return '<!doctype html><title>404</title><h1>Not Found</h1>';
}

const notFoundHtml = renderRootNotFound();

function isInsideRoot(candidate) {
	const relativePath = relative(realRoot, candidate);
	return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

async function closeFile(handle) {
	try {
		await handle?.close();
	} catch {
		// Closing an already-closed or failed descriptor is best effort.
	}
}

async function safeExistingFile(candidate) {
	let handle;
	try {
		handle = await open(candidate, 'r');
		const metadata = await handle.stat();
		if (!metadata.isFile()) {
			await closeFile(handle);
			return null;
		}
		const resolved = await realpath(candidate);
		if (!isInsideRoot(resolved)) {
			await closeFile(handle);
			return null;
		}
		// The path can be exchanged after open() or realpath(). Compare its current
		// identity with the already-open descriptor; subsequent replacements cannot
		// change the file that this request will stream.
		const pathMetadata = await stat(resolved);
		if (!pathMetadata.isFile() || pathMetadata.dev !== metadata.dev || pathMetadata.ino !== metadata.ino) {
			await closeFile(handle);
			return null;
		}
		return { handle, path: resolved, size: metadata.size };
	} catch {
		await closeFile(handle);
		return null;
	}
}

export async function resolveFile(urlPath) {
	let decoded;
	try {
		decoded = decodeURIComponent(urlPath);
	} catch {
		return null;
	}
	if (decoded.includes('\0')) return null;

	const safe = normalize(decoded).replace(/^([/\\])+/, '');
	let file = join(root, safe);
	const relativePath = relative(root, file);
	if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return null;

	try {
		const metadata = await stat(file);
		if (metadata.isDirectory()) return safeExistingFile(join(file, 'index.html'));
	} catch {
		if (!extname(file)) file += '.html';
	}

	const result = await safeExistingFile(file);
	if (!result) return null;
	const servedPath = relative(realRoot, result.path).replace(/\\/g, '/');
	// 所有未命中统一走根 404；不单独使用 docs/404.html。
	if (servedPath === 'docs/404.html' || servedPath === '404.html') {
		await closeFile(result.handle);
		return null;
	}
	return result;
}

function endText(res, status, body, extraHeaders = {}) {
	res.writeHead(status, {
		...securityHeaders,
		'Content-Type': 'text/plain; charset=utf-8',
		...extraHeaders,
	});
	res.end(body);
}

async function handleRequest(req, res) {
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		// Drain ignored request bodies so a client cannot pin the loopback socket or
		// leave IncomingMessage buffers alive after the early response.
		req.resume();
		endText(res, 405, '', { Allow: 'GET, HEAD' });
		return;
	}

	let urlPath;
	try {
		urlPath = new URL(req.url ?? '/', 'http://localhost').pathname;
	} catch {
		endText(res, 400, req.method === 'HEAD' ? '' : 'Bad Request');
		return;
	}

	const file = await resolveFile(urlPath);
	if (!file) {
		res.writeHead(404, {
			...securityHeaders,
			'Content-Length': Buffer.byteLength(notFoundHtml),
			'Content-Type': 'text/html; charset=utf-8',
		});
		res.end(req.method === 'HEAD' ? undefined : notFoundHtml);
		return;
	}

	try {
		res.writeHead(200, {
			...securityHeaders,
			'Content-Length': file.size,
			'Content-Type': mime[extname(file.path).toLowerCase()] ?? 'application/octet-stream',
		});
		if (req.method === 'HEAD') {
			res.end();
			return;
		}
		await pipeline(file.handle.createReadStream(), res);
	} catch (error) {
		// A read or client disconnect must never crash the development server.
		if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined);
	} finally {
		await closeFile(file.handle);
	}
}

export function createAppServer() {
	return createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			console.error(error);
			if (!res.headersSent) endText(res, 500, 'Internal Server Error');
			else if (!res.destroyed) res.destroy();
		});
	});
}

export function listen(port, attemptsLeft) {
	const server = createAppServer();
	server.once('error', (error) => {
		if (error && error.code === 'EADDRINUSE' && attemptsLeft > 0) {
			const next = port + 1;
			console.warn(`端口 ${port} 已被占用，尝试 ${next} …`);
			listen(next, attemptsLeft - 1);
			return;
		}
		if (error && error.code === 'EADDRINUSE') {
			console.error(
				`无法启动：端口 ${preferredPort}–${port} 均被占用。\n` +
					`可先结束占用进程，或指定空闲端口：PORT=4330 npm run dev`,
			);
			process.exitCode = 1;
			return;
		}
		console.error(error);
		process.exitCode = 1;
	});
	server.listen(port, '127.0.0.1', () => {
		console.log(`主站开发服务器: http://127.0.0.1:${port}`);
		console.log('（本地始终按根路径服务，与 npm run build 一致；GitHub Pages 请用 npm run build:gh）');
	});
	return server;
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMainModule) listen(preferredPort, 20);
