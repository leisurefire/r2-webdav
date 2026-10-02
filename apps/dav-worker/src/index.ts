import { cookieMutationAllowed, requestOriginAllowed } from '@r2-webdav/shared-types';
import type { Env } from './env';
import { handleApi } from './api';
import { authorizeDav, authorizeSession, sessionCookie, type SessionContext } from './auth';
import { handleCalDav } from './caldav';
import { cancelBody, jsonError } from './shared/http';
import { ensureStorage } from './shared/storage';
import { handleWebDav } from './webdav';
import { handleMcp } from './mcp';
import { handleMcpTokens } from './mcp/auth';

const METHODS = [
	'GET',
	'HEAD',
	'POST',
	'PUT',
	'PATCH',
	'DELETE',
	'OPTIONS',
	'PROPFIND',
	'PROPPATCH',
	'REPORT',
	'MKCOL',
	'MKCALENDAR',
	'COPY',
	'MOVE',
	'LOCK',
	'UNLOCK',
];

let cachedCorsValue: string | undefined;
let cachedCorsOrigins = new Set<string>();

function configuredCorsOrigins(env: Env): ReadonlySet<string> {
	const configured = env.CORS_ORIGIN ?? '';
	if (configured === cachedCorsValue) return cachedCorsOrigins;
	const origins = new Set<string>();
	for (const rawValue of configured.split(',')) {
		const value = rawValue.trim();
		if (!value || value === '*' || value === 'null') continue;
		try {
			const url = new URL(value);
			const localHttp =
				url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
			if (
				(url.protocol !== 'https:' && !localHttp) ||
				url.username ||
				url.password ||
				url.pathname !== '/' ||
				url.search ||
				url.hash
			)
				continue;
			origins.add(url.origin);
		} catch {
			// Ignore unsafe or malformed deployment configuration entries.
		}
	}
	cachedCorsValue = configured;
	cachedCorsOrigins = origins;
	return origins;
}

function requestOrigin(request: Request): string | null {
	const value = request.headers.get('Origin');
	if (!value || value === 'null') return null;
	try {
		const url = new URL(value);
		return url.origin === value ? url.origin : null;
	} catch {
		return null;
	}
}

function applyCors(request: Request, response: Response, env: Env): Response {
	const headers = new Headers(response.headers);
	const origin = requestOrigin(request);
	headers.append('Vary', 'Origin');
	if (origin && configuredCorsOrigins(env).has(origin)) {
		headers.set('Access-Control-Allow-Origin', origin);
		headers.set('Access-Control-Allow-Credentials', 'true');
	}
	headers.set('Access-Control-Allow-Methods', METHODS.join(', '));
	headers.set(
		'Access-Control-Allow-Headers',
		'Authorization, Content-Type, Depth, Overwrite, Destination, Range, If, Lock-Token, Timeout, If-Match, If-None-Match, If-Modified-Since, If-Unmodified-Since, MCP-Protocol-Version',
	);
	headers.set(
		'Access-Control-Expose-Headers',
		'Content-Type, Content-Length, DAV, ETag, Last-Modified, Location, Content-Range, Lock-Token, Allow, Retry-After',
	);
	// Keep preflight caching short enough that newly added API methods roll out promptly.
	headers.set('Access-Control-Max-Age', '600');
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('Referrer-Policy', 'no-referrer');
	headers.set('X-Frame-Options', 'DENY');
	headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	if (new URL(request.url).protocol === 'https:') {
		headers.set('Strict-Transport-Security', 'max-age=31536000');
	}
	// This Worker serves data, not the SPA. Preserve stricter download policies.
	if (!headers.has('Content-Security-Policy')) {
		headers.set(
			'Content-Security-Policy',
			"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox",
		);
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function unauthorized(api: boolean, retryAfter = 0): Response {
	return api
		? jsonError('UNAUTHORIZED', 'Authentication required', 401)
		: new Response(retryAfter > 0 ? 'Too Many Authentication Attempts' : 'Unauthorized', {
				status: retryAfter > 0 ? 429 : 401,
				headers: {
					'WWW-Authenticate': 'Basic realm="r2-webdav"',
					...(retryAfter > 0 ? { 'Retry-After': String(retryAfter) } : {}),
				},
			});
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			return await handleRequest(request, env);
		} catch (error) {
			console.error('Worker request failed', error);
			await cancelBody(request.body);
			const response = new URL(request.url).pathname.startsWith('/api/v1/')
				? jsonError('INTERNAL_ERROR', 'The service is temporarily unavailable', 503)
				: new Response('Service temporarily unavailable', { status: 503 });
			response.headers.set('Retry-After', '1');
			return applyCors(request, response, env);
		}
	},
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === '/mcp') {
		const response = await handleMcp(request, env, configuredCorsOrigins(env));
		response.headers.set('Cache-Control', 'no-store');
		return applyCors(request, response, env);
	}
	const isApi = url.pathname.startsWith('/api/v1/');
	const isCalDav =
		url.pathname === '/caldav' || url.pathname.startsWith('/caldav/') || url.pathname === '/.well-known/caldav';
	const isLogin = url.pathname === '/api/v1/auth/login';
	const isHealth = url.pathname === '/api/v1/health';

	if (request.method === 'OPTIONS') {
		if (isApi) {
			await cancelBody(request.body);
			return applyCors(request, new Response(null, { status: 204 }), env);
		}
		if (isCalDav) {
			return applyCors(request, await handleCalDav(request, env), env);
		}
		return applyCors(request, await handleWebDav(request, env.bucket, env.NOTES_DB), env);
	}

	const origins = configuredCorsOrigins(env);
	const invalidLoginOrigin =
		isLogin &&
		request.method === 'POST' &&
		(request.headers.has('Origin') ? !requestOriginAllowed(request, origins) : request.headers.has('Sec-Fetch-Site'));
	if (invalidLoginOrigin || !cookieMutationAllowed(request, origins)) {
		await cancelBody(request.body);
		const response = isApi
			? jsonError('FORBIDDEN', 'Request origin is not allowed', 403)
			: new Response('Request origin is not allowed', { status: 403 });
		return applyCors(request, response, env);
	}

	if (isApi) {
		let session: SessionContext | null = null;
		if (!isLogin && !isHealth) {
			try {
				session = await authorizeSession(request, env);
			} catch (error) {
				console.error('Session validation failed', error);
				await cancelBody(request.body);
				return applyCors(
					request,
					jsonError('INTERNAL_ERROR', 'Session validation failed. Please sign in again.', 500),
					env,
				);
			}
		}
		if (!isLogin && !isHealth && url.pathname !== '/api/v1/auth/logout' && !session) {
			await cancelBody(request.body);
			return applyCors(request, unauthorized(true), env);
		}
		if (!isLogin && !isHealth && !url.pathname.startsWith('/api/v1/auth/')) await ensureStorage(env.bucket);
		const isMcpTokens =
			url.pathname === '/api/v1/auth/mcp-tokens' || url.pathname.startsWith('/api/v1/auth/mcp-tokens/');
		const response =
			isMcpTokens && session ? await handleMcpTokens(request, env, session) : await handleApi(request, env, session);
		if (session?.refreshed && !response.headers.has('Set-Cookie')) {
			const headers = new Headers(response.headers);
			headers.set('Set-Cookie', sessionCookie(session.token));
			return applyCors(
				request,
				new Response(response.body, { status: response.status, statusText: response.statusText, headers }),
				env,
			);
		}
		return applyCors(request, response, env);
	}

	let davAuthorization;
	try {
		davAuthorization = await authorizeDav(request, env);
	} catch (error) {
		console.error('DAV authentication failed', error);
		await cancelBody(request.body);
		return applyCors(request, new Response('Authentication service unavailable', { status: 503 }), env);
	}
	if (!davAuthorization.authorized) {
		await cancelBody(request.body);
		return applyCors(request, unauthorized(false, davAuthorization.retryAfter), env);
	}
	await ensureStorage(env.bucket);
	const response = isCalDav ? await handleCalDav(request, env) : await handleWebDav(request, env.bucket, env.NOTES_DB);
	return applyCors(request, response, env);
}
