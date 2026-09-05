import { isRecord, isUuid, readJsonBody, type ApiErrorCode, type ApiResponse } from '@r2-webdav/shared-types';
import { authenticatedUser, cookieMutationAllowed, withSessionHeaders } from '../../_shared/session';

interface Env {
	NOTES_DB: D1Database;
	API_KEY: string;
}

interface StoredChatMessage {
	role: 'user' | 'assistant';
	content: string;
	thinking?: string;
}

interface StoredChatChange {
	from: number;
	to: number;
	original: string;
	generated: string;
	status?: 'active' | 'reverted';
	updatedAt: string;
}

interface StoredChat {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	contextKey: string;
	contextLabel: string;
	messages: StoredChatMessage[];
	latestChange?: StoredChatChange;
}

const UPSTREAM = 'https://newapi.127631.xyz/v1';
const encoder = new TextEncoder();
const MAX_AI_REQUEST_BYTES = 384 * 1024;
const MAX_CHAT_MUTATION_BYTES = 2 * 1024 * 1024;
const MAX_STORED_CHATS_LENGTH = 2_000_000;
const MAX_MESSAGE_LENGTH = 120_000;
const MAX_MESSAGES_PER_CHAT = 80;
const MAX_CHAT_CANDIDATES_TO_SCAN = 100;
const MAX_MESSAGE_CANDIDATES_TO_SCAN = 1_000;
const MAX_CHAT_HISTORY_CHARS = 64_000;
const MAX_PROMPT_CHARS = 200_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 1024 * 1024;
const MAX_CHAT_CAS_ATTEMPTS = 12;
const MODELS_TIMEOUT_MS = 20_000;
const GENERATION_TIMEOUT_MS = 2 * 60_000;
const GENERATION_RATE_WINDOW_MS = 60_000;
const MAX_GENERATIONS_PER_WINDOW = 20;
const AI_RATE_LIMIT_TABLE = 'r2_webdav_ai_rate_limits';
const rateLimitInitializations = new WeakMap<D1Database, Promise<void>>();
const rateLimitCleanupTimes = new WeakMap<D1Database, number>();

function json<T>(payload: ApiResponse<T>, status = 200): Response {
	return Response.json(payload, {
		status,
		headers: {
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Referrer-Policy': 'no-referrer',
			'X-Frame-Options': 'DENY',
		},
	});
}

function fail(message: string, status: number): Response {
	const codes: Partial<Record<number, ApiErrorCode>> = {
		401: 'UNAUTHORIZED',
		403: 'FORBIDDEN',
		404: 'NOT_FOUND',
		405: 'METHOD_NOT_ALLOWED',
		409: 'CONFLICT',
		413: 'PAYLOAD_TOO_LARGE',
		429: 'RATE_LIMITED',
		500: 'INTERNAL_ERROR',
		502: 'INTERNAL_ERROR',
		503: 'INTERNAL_ERROR',
	};
	return json({ ok: false, error: { code: codes[status] ?? 'BAD_REQUEST', message } }, status);
}

async function ensureRateLimitTable(database: D1Database): Promise<void> {
	const existing = rateLimitInitializations.get(database);
	if (existing) return existing;
	const initialization = database
		.batch([
			database.prepare(`CREATE TABLE IF NOT EXISTS ${AI_RATE_LIMIT_TABLE} (
				key_hash TEXT PRIMARY KEY,
				window_started_at INTEGER NOT NULL,
				requests INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`),
			database.prepare(
				`CREATE INDEX IF NOT EXISTS r2_webdav_ai_rate_limits_updated ON ${AI_RATE_LIMIT_TABLE}(updated_at)`,
			),
		])
		.then(() => undefined)
		.catch((error) => {
			rateLimitInitializations.delete(database);
			throw error;
		});
	rateLimitInitializations.set(database, initialization);
	return initialization;
}

async function generationRateKey(owner: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`generation:${owner}`)));
	return [...digest].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function consumeGenerationQuota(database: D1Database, owner: string): Promise<number> {
	await ensureRateLimitTable(database);
	const now = Date.now();
	if (now - (rateLimitCleanupTimes.get(database) ?? 0) >= 10 * 60_000) {
		rateLimitCleanupTimes.set(database, now);
		try {
			await database
				.prepare(
					`DELETE FROM ${AI_RATE_LIMIT_TABLE} WHERE key_hash IN (
						SELECT key_hash FROM ${AI_RATE_LIMIT_TABLE} WHERE updated_at <= ? ORDER BY updated_at LIMIT 100
					)`,
				)
				.bind(now - 24 * 60 * 60_000)
				.run();
		} catch (error) {
			console.error('AI rate-limit cleanup failed', error);
		}
	}
	const key = await generationRateKey(owner);
	const cutoff = now - GENERATION_RATE_WINDOW_MS;
	const result = await database
		.prepare(
			`INSERT INTO ${AI_RATE_LIMIT_TABLE} (key_hash, window_started_at, requests, updated_at)
			 VALUES (?, ?, 1, ?)
			 ON CONFLICT(key_hash) DO UPDATE SET
			 window_started_at = CASE WHEN window_started_at <= ? THEN excluded.window_started_at ELSE window_started_at END,
			 requests = CASE WHEN window_started_at <= ? THEN 1 ELSE requests + 1 END,
			 updated_at = excluded.updated_at
			 WHERE window_started_at <= ? OR requests < ?`,
		)
		.bind(key, now, now, cutoff, cutoff, cutoff, MAX_GENERATIONS_PER_WINDOW)
		.run();
	if ((result.meta.changes ?? 0) > 0) return 0;
	const blocked = await database
		.prepare(`SELECT window_started_at FROM ${AI_RATE_LIMIT_TABLE} WHERE key_hash = ?`)
		.bind(key)
		.first<{ window_started_at: number }>();
	return Math.max(1, Math.ceil(((blocked?.window_started_at ?? now) + GENERATION_RATE_WINDOW_MS - now) / 1_000));
}

function methodNotAllowed(): Response {
	const response = fail('Method not allowed', 405);
	response.headers.set('Allow', 'GET, POST, PUT, PATCH, DELETE');
	return response;
}

async function readObjectBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
		await cancelStream(request.body);
		return fail('Content-Type must be application/json', 415);
	}
	const result = await readJsonBody(request, maxBytes);
	if (!result.ok)
		return fail(
			result.tooLarge ? 'Request body is too large' : 'Request body must be valid JSON',
			result.tooLarge ? 413 : 400,
		);
	return isRecord(result.value) ? result.value : fail('Request body must be a JSON object', 400);
}

function parseChats(value: string | null): StoredChat[] {
	if (
		value !== null &&
		(value.length > MAX_STORED_CHATS_LENGTH || encoder.encode(value).byteLength > MAX_STORED_CHATS_LENGTH)
	)
		return [];
	try {
		const parsed = JSON.parse(value ?? '[]') as unknown;
		if (!Array.isArray(parsed)) return [];
		const chats: StoredChat[] = [];
		for (let index = 0; index < Math.min(parsed.length, MAX_CHAT_CANDIDATES_TO_SCAN); index += 1) {
			const normalized = normalizeChat(parsed[index]);
			if (normalized) chats.push(normalized);
			if (chats.length === 12) break;
		}
		return chats;
	} catch {
		return [];
	}
}

function timestamp(value: unknown, fallback: string): string {
	return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : fallback;
}

function normalizeMessages(value: unknown): StoredChatMessage[] | null {
	if (!Array.isArray(value)) return null;
	const messages: StoredChatMessage[] = [];
	let scanned = 0;
	for (let index = value.length - 1; index >= 0 && scanned < MAX_MESSAGE_CANDIDATES_TO_SCAN; index -= 1) {
		scanned += 1;
		const message = value[index];
		if (
			!isRecord(message) ||
			(message.role !== 'user' && message.role !== 'assistant') ||
			typeof message.content !== 'string'
		)
			continue;
		messages.push({
			role: message.role,
			content: message.content.slice(0, MAX_MESSAGE_LENGTH),
			...(typeof message.thinking === 'string' && message.thinking
				? { thinking: message.thinking.slice(0, 4_000) }
				: {}),
		});
		if (messages.length === MAX_MESSAGES_PER_CHAT) break;
	}
	return messages.reverse();
}

function normalizeChange(value: unknown): StoredChatChange | undefined {
	if (
		!isRecord(value) ||
		!Number.isSafeInteger(value.from) ||
		!Number.isSafeInteger(value.to) ||
		(value.from as number) < 0 ||
		(value.to as number) < (value.from as number) ||
		typeof value.original !== 'string' ||
		typeof value.generated !== 'string'
	)
		return undefined;
	return {
		from: value.from as number,
		to: value.to as number,
		original: value.original.slice(0, MAX_MESSAGE_LENGTH),
		generated: value.generated.slice(0, MAX_MESSAGE_LENGTH),
		status: value.status === 'reverted' ? 'reverted' : 'active',
		updatedAt: timestamp(value.updatedAt, new Date().toISOString()),
	};
}

function normalizeChat(value: unknown, expectedId?: string): StoredChat | null {
	if (
		!isRecord(value) ||
		!isUuid(value.id) ||
		(expectedId && value.id !== expectedId) ||
		typeof value.title !== 'string'
	) {
		return null;
	}
	const messages = normalizeMessages(value.messages);
	if (!messages) return null;
	const now = new Date().toISOString();
	const latestChange = normalizeChange(value.latestChange);
	return {
		id: value.id,
		title: value.title.replace(/\s+/g, ' ').trim().slice(0, 80) || 'New chat',
		createdAt: timestamp(value.createdAt, now),
		updatedAt: timestamp(value.updatedAt, now),
		contextKey: typeof value.contextKey === 'string' ? value.contextKey.slice(0, 200) : '',
		contextLabel: typeof value.contextLabel === 'string' ? value.contextLabel.slice(0, 200) : '',
		messages,
		...(latestChange ? { latestChange } : {}),
	};
}

function fitChats(chats: StoredChat[]): StoredChat[] {
	const fitted: StoredChat[] = [];
	let used = 2;
	for (const source of chats.slice(0, 12)) {
		let chat = source;
		let encodedBytes = encoder.encode(JSON.stringify(chat)).byteLength;
		if (encodedBytes + used > MAX_STORED_CHATS_LENGTH && chat.messages.length > 2) {
			let low = 1;
			let high = Math.floor((chat.messages.length - 1) / 2);
			let fitted: StoredChat | null = null;
			while (low <= high) {
				const middle = Math.floor((low + high) / 2);
				const candidate = { ...source, messages: source.messages.slice(middle * 2) };
				const bytes = encoder.encode(JSON.stringify(candidate)).byteLength;
				if (bytes + used <= MAX_STORED_CHATS_LENGTH) {
					fitted = candidate;
					encodedBytes = bytes;
					high = middle - 1;
				} else {
					low = middle + 1;
				}
			}
			if (fitted) chat = fitted;
		}
		if (encodedBytes + used > MAX_STORED_CHATS_LENGTH) continue;
		fitted.push(chat);
		used += encodedBytes + 1;
	}
	return fitted;
}

function boundedChatHistory(messages: readonly StoredChatMessage[]): string {
	const parts: string[] = [];
	let used = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		const part = `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`;
		const separator = parts.length ? 2 : 0;
		if (used + separator + part.length > MAX_CHAT_HISTORY_CHARS) break;
		parts.unshift(part);
		used += separator + part.length;
	}
	return parts.join('\n\n');
}

type ChatMutationResult<T> =
	| { kind: 'updated'; value: T }
	| { kind: 'note-not-found' }
	| { kind: 'mutation-rejected' }
	| { kind: 'storage-rejected' }
	| { kind: 'conflict' };

interface StoredChatsMutation<T> {
	chats: StoredChat[];
	value: T;
	requiredChatId?: string;
	committedValue?: (chats: StoredChat[]) => T;
}

async function mutateStoredChats<T>(
	env: Env,
	owner: string,
	noteId: string,
	mutate: (chats: StoredChat[]) => StoredChatsMutation<T> | null,
): Promise<ChatMutationResult<T>> {
	for (let attempt = 0; attempt < MAX_CHAT_CAS_ATTEMPTS; attempt += 1) {
		const row = await env.NOTES_DB.prepare('SELECT ai_chats FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
			.bind(noteId, owner)
			.first<{ ai_chats: string | null }>();
		if (!row) return { kind: 'note-not-found' };
		const mutation = mutate(parseChats(row.ai_chats));
		if (!mutation) return { kind: 'mutation-rejected' };
		const fitted = fitChats(mutation.chats);
		if (mutation.requiredChatId && !fitted.some((chat) => chat.id === mutation.requiredChatId)) {
			return { kind: 'storage-rejected' };
		}
		const next = JSON.stringify(fitted);
		const updated = await env.NOTES_DB.prepare(
			'UPDATE r2_webdav_notes SET ai_chats = ? WHERE id = ? AND user_id = ? AND ai_chats IS ?',
		)
			.bind(next, noteId, owner, row.ai_chats)
			.run();
		if ((updated.meta.changes ?? 0) > 0) {
			return { kind: 'updated', value: mutation.committedValue?.(fitted) ?? mutation.value };
		}
	}
	return { kind: 'conflict' };
}

function limitedByteStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let transferredBytes = 0;
	let finished = false;
	const finish = async (cancel: boolean, reason?: unknown) => {
		if (finished) return;
		finished = true;
		try {
			if (cancel) await reader.cancel(reason);
		} catch {
			// Preserve the original stream completion/error classification.
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// The runtime may already have detached the reader.
			}
		}
	};
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const chunk = await reader.read();
				if (chunk.done) {
					await finish(false);
					controller.close();
					return;
				}
				transferredBytes += chunk.value.byteLength;
				if (transferredBytes > maxBytes) {
					const error = new Error('AI response exceeded the size limit');
					await finish(true, error);
					controller.error(error);
					return;
				}
				controller.enqueue(chunk.value);
			} catch (error) {
				await finish(true, error);
				controller.error(error);
			}
		},
		async cancel(reason) {
			await finish(true, reason);
		},
	});
}

async function cancelStream(body: ReadableStream | null | undefined): Promise<void> {
	if (!body) return;
	try {
		await body.cancel();
	} catch {
		// A rejected or already-locked upstream body must not alter the response class.
	}
}

export async function readStreamedAnswer(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let eventLines: string[] = [];
	let eventLength = 0;
	const answerChunks: string[] = [];
	let answerLength = 0;
	let pendingHighSurrogate = '';
	let answerCapped = false;
	let receivedBytes = 0;
	const consumeEvent = (lines: readonly string[]): boolean => {
		const data = lines
			.filter((line) => line.startsWith('data:'))
			.map((line) => line.slice(5).replace(/^ /, ''))
			.join('\n')
			.trim();
		if (!data || data === '[DONE]') return data === '[DONE]';
		try {
			const payload = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
			const content = payload.choices?.[0]?.delta?.content;
			if (typeof content === 'string' && answerLength < MAX_MESSAGE_LENGTH) {
				let combined = content;
				if (pendingHighSurrogate && combined) {
					if (/^[\uDC00-\uDFFF]/.test(combined)) combined = pendingHighSurrogate + combined;
					pendingHighSurrogate = '';
				}
				// A provider may split one Unicode scalar across SSE delta frames.
				// Hold the high surrogate until the next delta instead of dropping it.
				if (/[\uD800-\uDBFF]$/.test(combined)) {
					pendingHighSurrogate = combined.slice(-1);
					combined = combined.slice(0, -1);
				}
				if (/^[\uDC00-\uDFFF]/.test(combined)) combined = combined.slice(1);
				const remaining = MAX_MESSAGE_LENGTH - answerLength;
				let addition = combined.slice(0, remaining);
				if (addition && /[\uD800-\uDBFF]$/.test(addition)) addition = addition.slice(0, -1);
				if (addition.length < combined.length) answerCapped = true;
				if (addition) {
					answerChunks.push(addition);
					answerLength += addition.length;
				}
			}
		} catch {
			// Ignore keep-alive frames from OpenAI-compatible gateways.
		}
		return false;
	};
	const consumeLine = (line: string): boolean => {
		if (line === '') {
			const done = consumeEvent(eventLines);
			eventLines = [];
			eventLength = 0;
			return done;
		}
		eventLines.push(line);
		eventLength += line.length;
		return false;
	};
	let reachedEof = false;
	try {
		while (true) {
			const chunk = await reader.read();
			receivedBytes += chunk.value?.byteLength ?? 0;
			if (receivedBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
				throw new Error('AI stream exceeded the archive limit');
			}
			buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done });
			let lineStart = 0;
			for (let lineEnd = 0; lineEnd < buffer.length; lineEnd += 1) {
				if (buffer[lineEnd] !== '\r' && buffer[lineEnd] !== '\n') continue;
				if (!chunk.done && buffer[lineEnd] === '\r' && lineEnd === buffer.length - 1) break;
				const line = buffer.slice(lineStart, lineEnd);
				if (buffer[lineEnd] === '\r' && buffer[lineEnd + 1] === '\n') lineEnd += 1;
				lineStart = lineEnd + 1;
				if (consumeLine(line)) return answerChunks.join('').trim();
				if (eventLines.length > 1_000) {
					throw new Error('AI stream event exceeded the line limit');
				}
			}
			buffer = buffer.slice(lineStart);
			if (eventLength + buffer.length > 1024 * 1024) {
				throw new Error('AI stream event exceeded the archive limit');
			}
			if (chunk.done) {
				reachedEof = true;
				if (buffer) consumeLine(buffer);
				if (eventLines.length > 0 && consumeEvent(eventLines)) return answerChunks.join('').trim();
				return answerChunks.join('').trim();
			}
			if (answerLength >= MAX_MESSAGE_LENGTH || answerCapped) return answerChunks.join('').trim();
		}
	} finally {
		if (!reachedEof) {
			try {
				await reader.cancel();
			} catch {
				// Preserve the archive result/error if cancellation itself fails.
			}
		}
		try {
			reader.releaseLock();
		} catch {
			// The stream implementation may already have detached the reader.
		}
	}
}

export async function saveChatAnswer(
	env: Env,
	owner: string,
	input: {
		noteId: string;
		conversationId: string;
		text: string;
		contextKey?: string;
		contextLabel?: string;
		thinking?: string;
	},
	answer: string,
): Promise<void> {
	if (!answer) return;
	const now = new Date().toISOString();
	const result = await mutateStoredChats(env, owner, input.noteId, (chats) => {
		const existing = chats.find((item) => item.id === input.conversationId);
		const chat: StoredChat = existing
			? { ...existing, messages: [...existing.messages] }
			: {
					id: input.conversationId,
					title: input.text.replace(/\s+/g, ' ').slice(0, 36) || 'New chat',
					createdAt: now,
					updatedAt: now,
					contextKey: input.contextKey ?? '',
					contextLabel: input.contextLabel ?? '',
					messages: [],
				};
		chat.updatedAt = now;
		const previousUser = chat.messages.at(-2);
		const previousAnswer = chat.messages.at(-1);
		const alreadyArchived =
			previousUser?.role === 'user' &&
			previousUser.content === input.text &&
			previousAnswer?.role === 'assistant' &&
			previousAnswer.content === answer;
		if (!alreadyArchived) {
			chat.messages.push(
				{ role: 'user', content: input.text },
				{
					role: 'assistant',
					content: answer,
					...(input.thinking ? { thinking: input.thinking.slice(0, 4000) } : {}),
				},
			);
		}
		return {
			chats: [chat, ...chats.filter((item) => item.id !== chat.id)],
			value: undefined,
			requiredChatId: chat.id,
		};
	});
	if (result.kind === 'storage-rejected') throw new Error('AI chat history exceeds the storage limit');
	if (result.kind === 'conflict') throw new Error('AI chat history changed too frequently');
}

export const onRequest = withSessionHeaders<Env>(async ({ request, env, waitUntil }, responseHeaders) => {
	try {
		if (!cookieMutationAllowed(request)) return fail('Request origin is not allowed', 403);
		const owner = await authenticatedUser(request, env, responseHeaders);
		if (!owner) return fail('Authentication required', 401);
		if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return methodNotAllowed();
		if (request.method === 'GET') {
			const url = new URL(request.url);
			if (url.searchParams.get('resource') === 'chats') {
				const noteId = url.searchParams.get('noteId') ?? '';
				if (!isUuid(noteId)) return fail('Invalid note ID', 400);
				const row = await env.NOTES_DB.prepare('SELECT ai_chats FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
					.bind(noteId, owner)
					.first<{ ai_chats: string | null }>();
				if (!row) return fail('Note not found', 404);
				return json({ ok: true, data: { chats: parseChats(row.ai_chats) } });
			}
			if (url.searchParams.get('resource') !== 'models') return fail('Unknown AI resource', 404);
			if (!env.API_KEY) return fail('AI service is not configured', 503);
			const response = await fetch(`${UPSTREAM}/models`, {
				headers: { Authorization: `Bearer ${env.API_KEY}` },
				signal: AbortSignal.any([request.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]),
			});
			if (!response.ok) {
				await cancelStream(response.body);
				return fail('AI model service is unavailable', 502);
			}
			const modelBody = await readJsonBody(response, MAX_MODELS_RESPONSE_BYTES);
			if (!modelBody.ok || !isRecord(modelBody.value)) return fail('AI model service returned invalid data', 502);
			const payload = modelBody.value;
			const rows = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
			const models = [
				...new Set(
					rows
						.slice(0, 500)
						.map((item) =>
							typeof item === 'string'
								? item.trim()
								: isRecord(item) && typeof item.id === 'string'
									? item.id.trim()
									: '',
						)
						.filter((id): id is string => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(id)),
				),
			];
			return json({ ok: true, data: { models } });
		}
		if (request.method === 'PATCH' || request.method === 'PUT' || request.method === 'DELETE') {
			const url = new URL(request.url);
			if (url.searchParams.get('resource') !== 'chats') return fail('Unknown AI resource', 404);
			const noteId = url.searchParams.get('noteId') ?? '';
			const chatId = url.searchParams.get('chatId') ?? '';
			if (!isUuid(noteId) || !isUuid(chatId)) return fail('Invalid chat ID', 400);
			let mutation: ChatMutationResult<StoredChat | null>;
			if (request.method === 'PUT') {
				const input = await readObjectBody(request, MAX_CHAT_MUTATION_BYTES);
				if (input instanceof Response) return input;
				const normalized = normalizeChat(input.chat, chatId);
				if (!normalized) return fail('Invalid chat', 400);
				normalized.updatedAt = new Date().toISOString();
				mutation = await mutateStoredChats(env, owner, noteId, (chats) => ({
					chats: [normalized, ...chats.filter((item) => item.id !== chatId)],
					value: normalized,
					requiredChatId: chatId,
					committedValue: (stored) => stored.find((chat) => chat.id === chatId)!,
				}));
			} else if (request.method === 'DELETE') {
				mutation = await mutateStoredChats(env, owner, noteId, (chats) => {
					const index = chats.findIndex((chat) => chat.id === chatId);
					if (index < 0) return null;
					return { chats: [...chats.slice(0, index), ...chats.slice(index + 1)], value: null };
				});
			} else {
				const input = await readObjectBody(request, MAX_CHAT_MUTATION_BYTES);
				if (input instanceof Response) return input;
				let title: string | undefined;
				if (input.title !== undefined) {
					if (typeof input.title !== 'string') return fail('Invalid chat title', 400);
					title = input.title.replace(/\s+/g, ' ').trim().slice(0, 80);
					if (!title) return fail('Invalid chat title', 400);
				}
				let messages: StoredChatMessage[] | undefined;
				if (input.messages !== undefined) {
					messages = normalizeMessages(input.messages) ?? undefined;
					if (!messages) return fail('Invalid chat messages', 400);
				}
				const clearsLatestChange = input.latestChange === null;
				let latestChange: StoredChatChange | undefined;
				if (input.latestChange !== null && input.latestChange !== undefined) {
					latestChange = normalizeChange(input.latestChange);
					if (!latestChange) return fail('Invalid chat change', 400);
				}
				const updatedAt = new Date().toISOString();
				mutation = await mutateStoredChats(env, owner, noteId, (chats) => {
					const index = chats.findIndex((chat) => chat.id === chatId);
					if (index < 0) return null;
					const chat: StoredChat = {
						...chats[index],
						...(title === undefined ? {} : { title }),
						...(messages === undefined ? {} : { messages }),
						updatedAt,
					};
					if (clearsLatestChange) delete chat.latestChange;
					else if (latestChange) chat.latestChange = latestChange;
					return {
						chats: [chat, ...chats.filter((item) => item.id !== chatId)],
						value: chat,
						requiredChatId: chatId,
						committedValue: (stored) => stored.find((item) => item.id === chatId)!,
					};
				});
			}
			if (mutation.kind === 'note-not-found') return fail('Note not found', 404);
			if (mutation.kind === 'mutation-rejected') return fail('Chat not found', 404);
			if (mutation.kind === 'storage-rejected') return fail('Chat is too large to store', 413);
			if (mutation.kind === 'conflict') return fail('Chat changed concurrently; retry the request', 409);
			return json({ ok: true, data: { chat: mutation.value } });
		}
		if (request.method !== 'POST') return methodNotAllowed();
		if (!env.API_KEY) return fail('AI service is not configured', 503);
		const input = await readObjectBody(request, MAX_AI_REQUEST_BYTES);
		if (input instanceof Response) return input;
		const actions = new Set(['generate', 'summarize', 'polish', 'rewrite', 'chat', 'calendar']);
		if (
			typeof input.model !== 'string' ||
			!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(input.model.trim()) ||
			typeof input.action !== 'string' ||
			!actions.has(input.action) ||
			typeof input.text !== 'string' ||
			!input.text.trim() ||
			input.text.length > MAX_MESSAGE_LENGTH ||
			(input.instruction !== undefined &&
				(typeof input.instruction !== 'string' || input.instruction.length > 20_000)) ||
			(input.context !== undefined && (typeof input.context !== 'string' || input.context.length > 100_000)) ||
			(input.editableContext !== undefined &&
				(typeof input.editableContext !== 'string' || input.editableContext.length > 100_000)) ||
			(input.contextKey !== undefined && (typeof input.contextKey !== 'string' || input.contextKey.length > 200)) ||
			(input.contextLabel !== undefined &&
				(typeof input.contextLabel !== 'string' || input.contextLabel.length > 200)) ||
			(input.thinking !== undefined && (typeof input.thinking !== 'string' || input.thinking.length > 4_000))
		)
			return fail('Invalid AI request', 400);
		if (input.mode !== undefined && input.mode !== 'ask' && input.mode !== 'edit') return fail('Invalid AI mode', 400);
		const model = input.model.trim();
		const action = input.action;
		const text = input.text;
		const language =
			action === 'calendar'
				? 'Use the same language as the user request for titles and the summary. Return JSON only.'
				: action === 'chat'
					? 'Use the same language as the user request. Follow the response envelope exactly.'
					: action === 'rewrite'
						? 'Use the same language as the user text. Do not wrap the whole answer in code fences.'
						: 'Use the same language as the user text. Return Markdown only, without code fences or commentary.';
		const selectionAction = action === 'summarize' || action === 'polish' || action === 'rewrite';
		let chatHistory = '';
		let noteId: string | undefined;
		let conversationId: string | undefined;
		if (action === 'chat') {
			if (!input.noteId || !input.conversationId || !isUuid(input.noteId) || !isUuid(input.conversationId))
				return fail('Invalid chat request', 400);
			noteId = input.noteId;
			conversationId = input.conversationId;
			const row = await env.NOTES_DB.prepare('SELECT ai_chats FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
				.bind(noteId, owner)
				.first<{ ai_chats: string | null }>();
			if (!row) return fail('Note not found', 404);
			const messages = parseChats(row.ai_chats).find((item) => item.id === conversationId)?.messages ?? [];
			chatHistory = boundedChatHistory(messages);
		}
		const chatEdit = action === 'chat' && input.mode === 'edit';
		const task =
			action === 'calendar'
				? [
						'Plan calendar changes from the user request and the supplied calendar context.',
						'Return exactly one JSON object and no Markdown fences: {"summary":"short explanation","operations":[...]}.',
						'Each operation is one of:',
						'{"action":"create","event":{"title":"...","start":"ISO-8601 with timezone","end":"ISO-8601 with timezone","allDay":false,"location":"","description":""}}',
						'{"action":"update","uid":"exact UID from context","changes":{"title":"...","start":"ISO-8601 with timezone","end":"ISO-8601 with timezone","allDay":false,"location":"","description":""}}',
						'{"action":"delete","uid":"exact UID from context"}.',
						'Use only the fields that need changing. Never invent a UID for update or delete. Never modify more than 20 events.',
						'If the request is ambiguous or cannot be completed from context, return an empty operations array and explain what is missing in summary.',
						'Interpret relative dates from the Current time and Time zone in the context. End must always be later than start.',
					].join(' ')
				: action === 'chat'
					? chatEdit
						? [
								'Classify the request as either an edit or a question.',
								'For an edit, begin with exactly [[R2_EDIT]] on its own line. Then return one or more SEARCH/REPLACE blocks in this exact form:',
								'<<<<<<< SEARCH\nexact text copied verbatim from Editable Markdown\n=======\nreplacement Markdown\n>>>>>>> REPLACE',
								'Use the smallest unique passage needed for each edit. Every SEARCH must be copied exactly from Editable Markdown, without line numbers. Use multiple non-overlapping blocks for separate passages. Never omit unrelated text by putting a partial document in a replacement.',
								'For a question or any request that does not modify the note, begin with exactly [[R2_ANSWER]] on its own line, then answer briefly in Markdown.',
								'Only answers use citations. Every factual claim taken from the note must end with [[cite:START-END]] using the numbered context. Never add citations inside edit patches.',
								'If the context does not contain the answer or an edit cannot be expressed safely, return an answer and explain that directly.',
							].join(' ')
						: [
								'Begin with exactly [[R2_ANSWER]] on its own line.',
								'Answer the user question using the supplied note context.',
								'Do not propose or perform edits to the note.',
								'Every factual claim taken from the note must end with one or more citations in the exact form [[cite:START-END]], using the provided line numbers.',
								'Use the smallest line range that supports the claim. Never invent a line number.',
								'If the context does not contain the answer, say so directly.',
							].join(' ')
					: input.action === 'summarize'
						? 'Summarize ONLY the selected text below. Do not use or invent content outside that selection. Return only the summary body.'
						: input.action === 'polish'
							? 'Polish ONLY the selected text below while preserving meaning and Markdown structure. Do not expand to other document content. Return only the polished Markdown.'
							: input.action === 'rewrite'
								? [
										'Edit ONLY the selected text below according to the instruction.',
										'Do not rewrite or include content outside the selection.',
										'First line: one short plain-language sentence (no Markdown heading) describing what you changed.',
										'Then a blank line.',
										'Then the full rewritten Markdown for the selection only.',
									].join(' ')
								: 'Write a useful Markdown note from the request. Start with a single H1 heading (# Title), then a blank line, then the body.';
		const requestPart = selectionAction ? `Selected text:\n${text}` : `Request:\n${text}`;
		const baseParts = [task, language, input.instruction ? `Instruction: ${input.instruction}` : ''].filter(Boolean);
		const baseLength = baseParts.reduce((total, part) => total + part.length, 0) + baseParts.length * 2;
		let remaining = Math.max(0, MAX_PROMPT_CHARS - baseLength - requestPart.length - 2);
		const contextParts: string[] = [];
		const appendContext = (label: string, value: string | undefined, keepTail = false) => {
			if (!value || remaining <= label.length + 3) return;
			const available = remaining - label.length - 3;
			let clipped = keepTail ? value.slice(-available) : value.slice(0, available);
			if (clipped && /^[\uDC00-\uDFFF]/.test(clipped)) clipped = clipped.slice(1);
			if (clipped && /[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
			const part = `${label}\n${clipped}`;
			contextParts.push(part);
			remaining -= part.length + 2;
		};
		if (chatEdit) appendContext('Editable Markdown (exact, unnumbered):', input.editableContext as string | undefined);
		if (!selectionAction) appendContext('Numbered note context:', input.context as string | undefined);
		appendContext('Earlier conversation:', chatHistory || undefined, true);
		const prompt = [...baseParts, ...contextParts, requestPart].join('\n\n');
		const retryAfter = await consumeGenerationQuota(env.NOTES_DB, owner);
		if (retryAfter > 0) {
			const response = fail('Too many AI generation requests; try again later', 429);
			response.headers.set('Retry-After', String(retryAfter));
			return response;
		}
		const upstream = await fetch(`${UPSTREAM}/chat/completions`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${env.API_KEY}`,
				'Content-Type': 'application/json',
				Accept: 'text/event-stream',
			},
			body: JSON.stringify({
				model,
				stream: true,
				temperature: input.action === 'calendar' ? 0.1 : 0.35,
				messages: [
					{
						role: 'system',
						content:
							input.action === 'calendar'
								? 'You are a careful calendar planning engine. You propose structured operations but never claim they were applied.'
								: 'You are a careful Markdown editor inside a personal notes app.',
					},
					{ role: 'user', content: prompt },
				],
			}),
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(GENERATION_TIMEOUT_MS)]),
		});
		if (!upstream.ok || !upstream.body) {
			await cancelStream(upstream.body);
			return fail('AI generation failed', 502);
		}
		let responseBody = limitedByteStream(upstream.body, MAX_UPSTREAM_RESPONSE_BYTES);
		if (action === 'chat') {
			const [clientBody, archiveBody] = responseBody.tee();
			responseBody = clientBody;
			waitUntil(
				readStreamedAnswer(archiveBody)
					.then((answer) =>
						saveChatAnswer(
							env,
							owner,
							{
								noteId: noteId!,
								conversationId: conversationId!,
								text,
								contextKey: typeof input.contextKey === 'string' ? input.contextKey : undefined,
								contextLabel: typeof input.contextLabel === 'string' ? input.contextLabel : undefined,
								thinking: typeof input.thinking === 'string' ? input.thinking : undefined,
							},
							answer,
						),
					)
					.catch((error) => console.error('AI chat history save failed', error)),
			);
		}
		return new Response(responseBody, {
			status: 200,
			headers: {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Referrer-Policy': 'no-referrer',
				'X-Frame-Options': 'DENY',
			},
		});
	} catch (cause) {
		console.error('AI function failed', cause);
		return fail('AI service is unavailable', 502);
	} finally {
		// Release bodies rejected before parsing (auth, CSRF, routing, method,
		// configuration, validation, or rate-limit failures).
		await cancelStream(request.body);
	}
});
