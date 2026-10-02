import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isRecord, readJsonBody, requestOriginAllowed } from '@r2-webdav/shared-types';
import type { Env } from '../env';
import { cancelBody, jsonError, methodNotAllowed } from '../shared/http';
import { authorizeMcp } from './auth';
import { createMcpServer } from './tools';

export async function handleMcp(request: Request, env: Env, origins: ReadonlySet<string>): Promise<Response> {
	try {
		if (env.MCP_ENABLED !== 'true') return jsonError('NOT_FOUND', 'MCP is disabled', 404);
		const url = new URL(request.url);
		if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
			return jsonError('FORBIDDEN', 'MCP requires HTTPS', 403);
		if (request.headers.has('Origin') && !requestOriginAllowed(request, origins))
			return jsonError('FORBIDDEN', 'Request origin is not allowed', 403);
		if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
		const principal = await authorizeMcp(request, env);
		if (principal instanceof Response) return principal;
		// No SSE listeners or protocol session state are retained between requests.
		if (request.method !== 'POST') return methodNotAllowed(['POST', 'OPTIONS']);
		if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''))
			return jsonError('BAD_REQUEST', 'Content-Type must be application/json', 415);
		const parsed = await readJsonBody(request, 512 * 1024);
		if (!parsed.ok)
			return Response.json(
				{
					jsonrpc: '2.0',
					id: null,
					error: {
						code: parsed.tooLarge ? -32600 : -32700,
						message: parsed.tooLarge ? 'Request exceeds 512 KiB' : 'Parse error',
					},
				},
				{ status: parsed.tooLarge ? 413 : 400 },
			);
		// One operation per request prevents JSON-RPC batches bypassing rate and work bounds.
		if (!isRecord(parsed.value))
			return Response.json(
				{ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'One JSON-RPC object is required' } },
				{ status: 400 },
			);
		const server = createMcpServer(env, principal);
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		try {
			await server.connect(transport);
			return await transport.handleRequest(request, { parsedBody: parsed.value });
		} finally {
			await server.close();
		}
	} catch {
		// Do not log third-party payloads or bearer credentials.
		const response = jsonError('INTERNAL_ERROR', 'MCP is temporarily unavailable. Check migrations and storage.', 503);
		response.headers.set('Retry-After', '1');
		return response;
	} finally {
		await cancelBody(request.body);
	}
}
