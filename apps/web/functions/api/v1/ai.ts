import {
	isRecord,
	isSessionToken,
	isUuid,
	readJsonBody,
	type ApiErrorCode,
	type ApiResponse,
} from '@r2-webdav/shared-types';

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
const MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 1024 * 1024;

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
		409: 'CONFLICT',
		413: 'PAYLOAD_TOO_LARGE',
		500: 'INTERNAL_ERROR',
		502: 'INTERNAL_ERROR',
		503: 'INTERNAL_ERROR',
	};
	return json({ ok: false, error: { code: codes[status] ?? 'BAD_REQUEST', message } }, status);
}

async function readObjectBody(request: Request, maxBytes: number): Promise<Record<string, unknown> | Response> {
	if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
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

function cookieMutationAllowed(request: Request): boolean {
	if (
		['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
		request.headers.get('Authorization')?.startsWith('Bearer ')
	)
		return true;
	if (!/(?:^|;\s*)r2_session=/.test(request.headers.get('Cookie') ?? '')) return true;
	return request.headers.get('Origin') === new URL(request.url).origin;
}

function token(request: Request): string | null {
	const bearer = request.headers.get('Authorization');
	if (bearer?.startsWith('Bearer ')) {
		const value = bearer.slice(7);
		return isSessionToken(value) ? value : null;
	}
	const cookie = request.headers.get('Cookie')?.match(/(?:^|;\s*)r2_session=([^;]+)/);
	if (!cookie) return null;
	try {
		const value = decodeURIComponent(cookie[1]);
		return isSessionToken(value) ? value : null;
	} catch {
		return null;
	}
}

async function authenticatedUser(request: Request, env: Env): Promise<string | null> {
	const value = token(request);
	if (!value) return null;
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
	const hash = [...digest].map((part) => part.toString(16).padStart(2, '0')).join('');
	const row = await env.NOTES_DB.prepare('SELECT user_id, expires_at FROM r2_webdav_sessions WHERE token_hash = ?')
		.bind(hash)
		.first<{ user_id: string; expires_at: string }>();
	const expiresAt = row ? Date.parse(row.expires_at) : Number.NaN;
	return row && Number.isFinite(expiresAt) && expiresAt > Date.now() ? row.user_id : null;
}

function parseChats(value: string | null): StoredChat[] {
	try {
		const parsed = JSON.parse(value ?? '[]') as unknown;
		return Array.isArray(parsed)
			? parsed
					.flatMap((chat) => {
						const normalized = normalizeChat(chat);
						return normalized ? [normalized] : [];
					})
					.slice(0, 12)
			: [];
	} catch {
		return [];
	}
}

function timestamp(value: unknown, fallback: string): string {
	return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : fallback;
}

function normalizeMessages(value: unknown): StoredChatMessage[] | null {
	if (!Array.isArray(value)) return null;
	return value
		.filter(
			(message): message is Record<string, unknown> & { role: StoredChatMessage['role']; content: string } =>
				isRecord(message) &&
				(message.role === 'user' || message.role === 'assistant') &&
				typeof message.content === 'string',
		)
		.slice(-MAX_MESSAGES_PER_CHAT)
		.map((message) => ({
			role: message.role,
			content: message.content.slice(0, MAX_MESSAGE_LENGTH),
			...(typeof message.thinking === 'string' && message.thinking
				? { thinking: message.thinking.slice(0, 4_000) }
				: {}),
		}));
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
		let encoded = JSON.stringify(chat);
		let encodedBytes = encoder.encode(encoded).byteLength;
		while (encodedBytes + used > MAX_STORED_CHATS_LENGTH && chat.messages.length > 2) {
			chat = { ...chat, messages: chat.messages.slice(2) };
			encoded = JSON.stringify(chat);
			encodedBytes = encoder.encode(encoded).byteLength;
		}
		if (encodedBytes + used > MAX_STORED_CHATS_LENGTH) continue;
		fitted.push(chat);
		used += encodedBytes + 1;
	}
	return fitted;
}

async function readStreamedAnswer(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let answer = '';
	let receivedBytes = 0;
	while (true) {
		const chunk = await reader.read();
		receivedBytes += chunk.value?.byteLength ?? 0;
		if (receivedBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
			await reader.cancel();
			throw new Error('AI stream exceeded the archive limit');
		}
		buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done });
		if (buffer.length > 1024 * 1024) throw new Error('AI stream event exceeded the archive limit');
		const events = buffer.split(/\n\n/);
		buffer = events.pop() ?? '';
		if (chunk.done && buffer.trim()) {
			events.push(buffer);
			buffer = '';
		}
		for (const event of events) {
			const line = event.split('\n').find((item) => item.startsWith('data:'));
			const value = line?.slice(5).trim();
			if (!value || value === '[DONE]') continue;
			try {
				const payload = JSON.parse(value) as { choices?: Array<{ delta?: { content?: string } }> };
				answer = (answer + (payload.choices?.[0]?.delta?.content ?? '')).slice(0, MAX_MESSAGE_LENGTH);
			} catch {
				// Ignore keep-alive frames from OpenAI-compatible gateways.
			}
		}
		if (chunk.done) return answer.trim();
	}
}

async function saveChatAnswer(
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
	const row = await env.NOTES_DB.prepare('SELECT ai_chats FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
		.bind(input.noteId, owner)
		.first<{ ai_chats: string | null }>();
	if (!row) return;
	const chats = parseChats(row.ai_chats);
	const now = new Date().toISOString();
	let chat = chats.find((item) => item.id === input.conversationId);
	if (!chat) {
		chat = {
			id: input.conversationId,
			title: input.text.replace(/\s+/g, ' ').slice(0, 36) || 'New chat',
			createdAt: now,
			updatedAt: now,
			contextKey: input.contextKey ?? '',
			contextLabel: input.contextLabel ?? '',
			messages: [],
		};
		chats.unshift(chat);
	}
	chat.updatedAt = now;
	chat.messages.push(
		{ role: 'user', content: input.text },
		{ role: 'assistant', content: answer, ...(input.thinking ? { thinking: input.thinking.slice(0, 4000) } : {}) },
	);
	const next = fitChats([chat, ...chats.filter((item) => item.id !== chat!.id)]);
	await env.NOTES_DB.prepare('UPDATE r2_webdav_notes SET ai_chats = ? WHERE id = ? AND user_id = ?')
		.bind(JSON.stringify(next), input.noteId, owner)
		.run();
}

export const onRequest: PagesFunction<Env> = async ({ request, env, waitUntil }) => {
	try {
		if (!cookieMutationAllowed(request)) return fail('Request origin is not allowed', 403);
		const owner = await authenticatedUser(request, env);
		if (!owner) return fail('Authentication required', 401);
		if (!env.API_KEY) return fail('AI service is not configured', 503);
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
			const response = await fetch(`${UPSTREAM}/models`, {
				headers: { Authorization: `Bearer ${env.API_KEY}` },
				signal: request.signal,
			});
			if (!response.ok) return fail('AI model service is unavailable', 502);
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
			const row = await env.NOTES_DB.prepare('SELECT ai_chats FROM r2_webdav_notes WHERE id = ? AND user_id = ?')
				.bind(noteId, owner)
				.first<{ ai_chats: string | null }>();
			if (!row) return fail('Note not found', 404);
			const chats = parseChats(row.ai_chats);
			const index = chats.findIndex((chat) => chat.id === chatId);
			if (request.method === 'PUT') {
				const input = await readObjectBody(request, MAX_CHAT_MUTATION_BYTES);
				if (input instanceof Response) return input;
				const normalized = normalizeChat(input.chat, chatId);
				if (!normalized) return fail('Invalid chat', 400);
				normalized.updatedAt = new Date().toISOString();
				const next = fitChats([normalized, ...chats.filter((item) => item.id !== chatId)]);
				await env.NOTES_DB.prepare('UPDATE r2_webdav_notes SET ai_chats = ? WHERE id = ? AND user_id = ?')
					.bind(JSON.stringify(next), noteId, owner)
					.run();
				return json({ ok: true, data: { chat: normalized } });
			}
			if (index < 0) return fail('Chat not found', 404);
			if (request.method === 'DELETE') chats.splice(index, 1);
			else {
				const input = await readObjectBody(request, MAX_CHAT_MUTATION_BYTES);
				if (input instanceof Response) return input;
				if (input.title !== undefined) {
					if (typeof input.title !== 'string') return fail('Invalid chat title', 400);
					const title = input.title.replace(/\s+/g, ' ').trim().slice(0, 80);
					if (!title) return fail('Invalid chat title', 400);
					chats[index].title = title;
				}
				if (input.messages !== undefined) {
					const messages = normalizeMessages(input.messages);
					if (!messages) return fail('Invalid chat messages', 400);
					chats[index].messages = messages;
				}
				if (input.latestChange === null) delete chats[index].latestChange;
				else if (input.latestChange !== undefined) {
					const latestChange = normalizeChange(input.latestChange);
					if (!latestChange) return fail('Invalid chat change', 400);
					chats[index].latestChange = latestChange;
				}
				chats[index].updatedAt = new Date().toISOString();
			}
			await env.NOTES_DB.prepare('UPDATE r2_webdav_notes SET ai_chats = ? WHERE id = ? AND user_id = ?')
				.bind(JSON.stringify(fitChats(chats)), noteId, owner)
				.run();
			return json({ ok: true, data: { chat: request.method === 'PATCH' ? chats[index] : null } });
		}
		if (request.method !== 'POST') return fail('Method not allowed', 405);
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
			chatHistory = messages
				.map((item) => `${item.role === 'user' ? 'User' : 'Assistant'}: ${item.content}`)
				.join('\n\n');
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
		const prompt = [
			task,
			language,
			input.instruction ? `Instruction: ${input.instruction}` : '',
			!selectionAction && input.context ? `Numbered note context:\n${input.context.slice(0, 100_000)}` : '',
			chatEdit && input.editableContext
				? `Editable Markdown (exact, unnumbered):\n${input.editableContext.slice(0, 100_000)}`
				: '',
			chatHistory ? `Earlier conversation:\n${chatHistory}` : '',
			selectionAction ? `Selected text:\n${text}` : `Request:\n${text}`,
		]
			.filter(Boolean)
			.join('\n\n');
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
			signal: request.signal,
		});
		if (!upstream.ok || !upstream.body) return fail('AI generation failed', 502);
		let transferredBytes = 0;
		let responseBody = upstream.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					transferredBytes += chunk.byteLength;
					if (transferredBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
						controller.error(new Error('AI response exceeded the size limit'));
						return;
					}
					controller.enqueue(chunk);
				},
			}),
		);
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
	}
};
