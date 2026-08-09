/**
 * 主站静态文件服务器（零依赖，仅本地开发用）。
 * - 始终按「根路径」服务 apps/site（与 npm run build 一致，与 build:gh 的子路径分离）
 * - 目录自动补 index.html，扩展名可省略（clean URL）
 * - 未命中时统一返回站点根目录 404.html（状态码 404）
 * - 404 优先从 404.template.html 按根路径渲染，避免上次 build:gh 残留子路径
 * - 默认端口 4321；被占用时自动尝试后续端口
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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
	'Referrer-Policy': 'no-referrer',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const mime = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.yaml': 'text/yaml; charset=utf-8',
	'.yml': 'text/yaml; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.webp': 'image/webp',
	'.webm': 'video/webm',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
};

function renderRootNotFound() {
	if (existsSync(notFoundTemplate)) {
		return readFileSync(notFoundTemplate, 'utf8')
			.replaceAll('__SITE_HOME__', '/')
			.replaceAll('__SITE_ASSETS__', '/assets');
	}
	if (existsSync(notFoundPage)) {
		return readFileSync(notFoundPage, 'utf8');
	}
	return '<!doctype html><title>404</title><h1>Not Found</h1>';
}

function resolveFile(urlPath) {
	let decoded;
	try {
		decoded = decodeURIComponent(urlPath);
	} catch {
		return null;
	}
	const safe = normalize(decoded).replace(/^([/\\])+/, '');
	let file = join(root, safe);
	const relativePath = relative(root, file);
	if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) return null;
	const safeExistingFile = (candidate) => {
		if (!existsSync(candidate) || !statSync(candidate).isFile()) return null;
		const resolved = realpathSync(candidate);
		const resolvedRelative = relative(realRoot, resolved);
		return resolvedRelative !== '..' && !resolvedRelative.startsWith(`..${sep}`) && !isAbsolute(resolvedRelative)
			? resolved
			: null;
	};

	// 所有未命中统一走根 404；不单独使用 docs/404.html
	if (existsSync(file) && statSync(file).isDirectory()) {
		const index = join(file, 'index.html');
		const safeIndex = safeExistingFile(index);
		if (safeIndex) return safeIndex;
		return null;
	}
	if (!existsSync(file) && !extname(file) && existsSync(file + '.html')) {
		file += '.html';
	}
	// 若命中的是 docs 内置 404，仍回落到站点统一 404
	const safeFile = safeExistingFile(file);
	if (safeFile) {
		const rel = safeFile.slice(realRoot.length).replace(/\\/g, '/');
		if (rel === '/docs/404.html' || rel === 'docs/404.html') return null;
		if (rel === '/404.html' || rel === '404.html') return null; // 走模板渲染
		return safeFile;
	}
	return null;
}

function createAppServer() {
	return createServer((req, res) => {
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, { Allow: 'GET, HEAD' });
			res.end();
			return;
		}
		const urlPath = new URL(req.url ?? '/', 'http://localhost').pathname;
		const file = resolveFile(urlPath);
		if (!file) {
			const html = renderRootNotFound();
			res.writeHead(404, {
				...securityHeaders,
				'Content-Type': 'text/html; charset=utf-8',
			});
			res.end(req.method === 'HEAD' ? undefined : html);
			return;
		}
		res.writeHead(200, {
			...securityHeaders,
			'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
		});
		if (req.method === 'HEAD') res.end();
		else createReadStream(file).pipe(res);
	});
}

function listen(port, attemptsLeft) {
	const server = createAppServer();
	server.once('error', (err) => {
		if (err && err.code === 'EADDRINUSE' && attemptsLeft > 0) {
			const next = port + 1;
			console.warn(`端口 ${port} 已被占用，尝试 ${next} …`);
			listen(next, attemptsLeft - 1);
			return;
		}
		if (err && err.code === 'EADDRINUSE') {
			console.error(
				`无法启动：端口 ${preferredPort}–${port} 均被占用。\n` +
					`可先结束占用进程，或指定空闲端口：PORT=4330 npm run dev`,
			);
			process.exit(1);
		}
		console.error(err);
		process.exit(1);
	});
	server.listen(port, '127.0.0.1', () => {
		console.log(`主站开发服务器: http://127.0.0.1:${port}`);
		console.log('（本地始终按根路径服务，与 npm run build 一致；GitHub Pages 请用 npm run build:gh）');
	});
}

listen(preferredPort, 20);
