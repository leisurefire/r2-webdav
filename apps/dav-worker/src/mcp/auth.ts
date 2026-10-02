import { isRecord, isUuid, readJsonBody, sessionTokenHash } from '@r2-webdav/shared-types';
import type { SessionContext } from '../auth';
import { DEFAULT_USER, type Env } from '../env';
import { cancelBody, jsonData, jsonError, methodNotAllowed } from '../shared/http';
import { normalizePath } from '../shared/storage';

export const MCP_SCOPES = [
	'files:read',
	'files:write',
	'notes:read',
	'notes:write',
	'notes:delete',
	'calendar:read',
	'calendar:write',
	'calendar:delete',
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
export interface McpPrincipal {
	id: string;
	userId: string;
	scopes: McpScope[];
	filePrefix: string | null;
	calendarIds: string[];
}

// Explicit migration required: a missing table fails closed instead of changing schema on AI requests.
export async function authorizeMcp(request: Request, env: Env): Promise<McpPrincipal | Response> {
	const match = /^Bearer (mcp_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get('Authorization') ?? '');
	const unauthorized = () => {
		const response = jsonError('UNAUTHORIZED', 'A valid MCP access token is required', 401);
		response.headers.set('WWW-Authenticate', 'Bearer realm="r2-webdav-mcp"');
		return response;
	};
	if (!match) return unauthorized();
	const now = Date.now();
	const row = await env.NOTES_DB.prepare(
		`SELECT id, user_id, scopes, file_prefix, calendar_ids FROM r2_webdav_mcp_tokens
		 WHERE token_hash = ? AND user_id = ? AND expires_at > ?`,
	)
		.bind(await sessionTokenHash(match[1]), DEFAULT_USER, now)
		.first<{
			id: string;
			user_id: string;
			scopes: string;
			file_prefix: string | null;
			calendar_ids: string;
		}>();
	if (!row) return unauthorized();
	const window = Math.floor(now / 60_000);
	const allowed = await env.NOTES_DB.prepare(
		`UPDATE r2_webdav_mcp_tokens SET
		 requests = CASE WHEN rate_window >= ? THEN requests + 1 ELSE 1 END,
		 rate_window = MAX(rate_window, ?), last_used_at = MAX(COALESCE(last_used_at, 0), ?)
		 WHERE id = ? AND expires_at > ? AND (rate_window < ? OR requests < 60) RETURNING id`,
	)
		.bind(window, window, now, row.id, now, window)
		.first();
	if (!allowed) {
		const response = jsonError('RATE_LIMITED', 'MCP token rate limit reached or token revoked', 429);
		response.headers.set('Retry-After', String(60 - (Math.floor(now / 1000) % 60)));
		return response;
	}
	return {
		id: row.id,
		userId: row.user_id,
		scopes: JSON.parse(row.scopes),
		filePrefix: row.file_prefix,
		calendarIds: JSON.parse(row.calendar_ids),
	};
}

export async function handleMcpTokens(request: Request, env: Env, session: SessionContext): Promise<Response> {
	try {
		const path = new URL(request.url).pathname;
		const id = path.slice('/api/v1/auth/mcp-tokens'.length).replace(/^\//, '');
		if (id) {
			if (!isUuid(id)) return jsonError('BAD_REQUEST', 'Invalid MCP token ID');
			if (request.method !== 'DELETE') return methodNotAllowed(['DELETE']);
			const deleted = await env.NOTES_DB.prepare(
				'DELETE FROM r2_webdav_mcp_tokens WHERE id = ? AND user_id = ? RETURNING id',
			)
				.bind(id, session.userId)
				.first();
			return deleted ? jsonData({ revoked: true }) : jsonError('NOT_FOUND', 'MCP token not found', 404);
		}
		if (request.method === 'GET') {
			const rows = await env.NOTES_DB.prepare(
				`SELECT id, name, scopes, file_prefix, calendar_ids, created_at, expires_at, last_used_at
				 FROM r2_webdav_mcp_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`,
			)
				.bind(session.userId)
				.all();
			return jsonData(rows.results);
		}
		if (request.method !== 'POST') return methodNotAllowed(['GET', 'POST']);
		if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''))
			return jsonError('BAD_REQUEST', 'Content-Type must be application/json', 415);
		const parsed = await readJsonBody(request, 8192);
		if (!parsed.ok)
			return jsonError(
				parsed.tooLarge ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
				'Invalid token request',
				parsed.tooLarge ? 413 : 400,
			);
		const input = parsed.value;
		if (
			!isRecord(input) ||
			Object.keys(input).some((key) => !['name', 'scopes', 'filePrefix', 'calendarIds', 'expiresInDays'].includes(key))
		)
			return jsonError('BAD_REQUEST', 'Invalid token fields');
		if (
			typeof input.name !== 'string' ||
			!input.name.trim() ||
			input.name.length > 100 ||
			/[\u0000-\u001f\u007f]/.test(input.name)
		)
			return jsonError('BAD_REQUEST', 'A token name of 1 to 100 characters is required');
		if (
			!Array.isArray(input.scopes) ||
			!input.scopes.length ||
			input.scopes.length > MCP_SCOPES.length ||
			input.scopes.some((scope) => !MCP_SCOPES.includes(scope as McpScope))
		)
			return jsonError('BAD_REQUEST', 'Explicit valid MCP scopes are required');
		const scopes = [...new Set(input.scopes)] as McpScope[];
		const days = input.expiresInDays ?? 7;
		if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 90)
			return jsonError('BAD_REQUEST', 'Token lifetime must be 1 to 90 days');
		const filePrefix = typeof input.filePrefix === 'string' ? normalizePath(input.filePrefix) : null;
		if (scopes.some((scope) => scope.startsWith('files:')) && (!filePrefix || filePrefix !== input.filePrefix))
			return jsonError('BAD_REQUEST', 'File scopes require an explicit non-root normalized filePrefix');
		const calendarIds = input.calendarIds ?? [];
		if (
			!Array.isArray(calendarIds) ||
			calendarIds.length > 20 ||
			calendarIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(id))
		)
			return jsonError('BAD_REQUEST', 'Invalid calendar IDs');
		if (scopes.some((scope) => scope.startsWith('calendar:')) && !calendarIds.length)
			return jsonError('BAD_REQUEST', 'Calendar scopes require explicit calendarIds');
		const now = Date.now();
		const tokenId = crypto.randomUUID();
		const secret = crypto.getRandomValues(new Uint8Array(32));
		const token = `mcp_${btoa(String.fromCharCode(...secret))
			.replaceAll('+', '-')
			.replaceAll('/', '_')
			.replace(/=+$/, '')}`;
		const expiresAt = now + days * 86_400_000;
		// Transactional prune + count/insert keeps the bound under concurrent issuance.
		const results = await env.NOTES_DB.batch([
			env.NOTES_DB.prepare('DELETE FROM r2_webdav_mcp_tokens WHERE user_id = ? AND expires_at <= ?').bind(
				session.userId,
				now,
			),
			env.NOTES_DB.prepare(
				`INSERT INTO r2_webdav_mcp_tokens (id, user_id, name, token_hash, scopes, file_prefix, calendar_ids, created_at, expires_at)
				 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM r2_webdav_mcp_tokens WHERE user_id = ?) < 20`,
			).bind(
				tokenId,
				session.userId,
				input.name.trim(),
				await sessionTokenHash(token),
				JSON.stringify(scopes),
				filePrefix,
				JSON.stringify(calendarIds),
				now,
				expiresAt,
				session.userId,
			),
		]);
		if (!results[1].meta.changes)
			return jsonError('CONFLICT', 'Revoke an existing MCP token before creating more (maximum 20)', 409);
		return jsonData(
			{
				id: tokenId,
				token,
				name: input.name.trim(),
				scopes,
				filePrefix,
				calendarIds,
				expiresAt: new Date(expiresAt).toISOString(),
			},
			{ status: 201 },
		);
	} finally {
		await cancelBody(request.body);
	}
}
