import { validModelId } from './modelId';
import { extractSseFrames, parseAiSseFrame } from './sse';
export { extractSseFrames, sseFrameData } from './sse';
import type {
	ApiResponse,
	BookmarkHub,
	CalendarEvent,
	CalendarSummary,
	DeviceSession,
	FileListing,
	Note,
	NoteFolder,
	NotePage,
	NoteSearchPage,
} from '@r2-webdav/shared-types';
import { isRecord, isSessionToken, readJsonBody } from '@r2-webdav/shared-types';
import {
	BACKEND_SESSION_TOKEN_KEY,
	isTestAccountUsername,
	isTestSession,
	localTestApi,
	loginTestAccount,
	logoutTestAccount,
	TEST_ACCOUNT_PASSWORD,
	TEST_SESSION_KEY,
} from './localTestAccount';
import {
	clearAccountLocalData,
	FILE_PREVIEW_CACHE_NAME,
	resumeAccountLocalDataWrites,
	tryGetLocalStorage,
	tryRemoveLocalStorage,
	trySetLocalStorage,
} from '../utils/storage';
import { isNoteSearchPage, validNoteSearchQuery } from '../notes/search';
import { noteMutationRequestFits, type NoteMutationRequest } from '../notes/validation';
import {
	isDesktop,
	desktopHasSession,
	desktopLogin,
	desktopClearSession,
	platformFetch,
	desktopUpload,
	desktopDownload,
	DesktopError,
} from '../platform/desktop';

const configuredApiBase = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, '');
const productionApiBase = 'https://r2-webdav-x.9694151.workers.dev';
const pageHost = typeof location === 'undefined' ? '' : location.hostname;
const pageOrigin = typeof location === 'undefined' ? '' : location.origin;
const isLocalDevelopment = pageHost === 'localhost' || pageHost === '127.0.0.1';
const configuredBasePointsToPages =
	!isLocalDevelopment && Boolean(configuredApiBase) && configuredApiBase === pageOrigin;
export const API_BASE =
	configuredApiBase && !configuredBasePointsToPages ? configuredApiBase : isLocalDevelopment ? '' : productionApiBase;
const notesApiBase = ((import.meta.env.VITE_NOTES_API_BASE as string | undefined) ?? '').replace(/\/$/, '');
const TOKEN_KEY = BACKEND_SESSION_TOKEN_KEY;
let transientSessionToken: string | null = null;
const SESSION_STARTED_EVENT = 'truespace:session-started';
const SESSION_ENDED_EVENT = 'truespace:session-ended';
const SESSION_CHANNEL_NAME = 'truespace-session-v1';
const SESSION_SOURCE_ID = crypto.randomUUID();
let accountSessionGeneration = 0;
const accountSessionRequestControllers = new Set<AbortController>();

function advanceSessionGeneration(): void {
	accountSessionGeneration += 1;
	for (const controller of accountSessionRequestControllers) controller.abort();
	accountSessionRequestControllers.clear();
}

function sessionRequestController(external: AbortSignal | undefined, timeoutMs: number) {
	const controller = new AbortController();
	accountSessionRequestControllers.add(controller);
	const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
	const abort = () => controller.abort();
	if (external?.aborted) controller.abort();
	else external?.addEventListener('abort', abort, { once: true });
	return {
		signal: controller.signal,
		cleanup: () => {
			window.clearTimeout(timeout);
			external?.removeEventListener('abort', abort);
			accountSessionRequestControllers.delete(controller);
		},
	};
}

function currentSessionToken(): string | null {
	if (isDesktop) return null;
	const stored = tryGetLocalStorage(TOKEN_KEY);
	if (isSessionToken(stored)) return stored;
	if (stored !== null) tryRemoveLocalStorage(TOKEN_KEY);
	return transientSessionToken;
}

function rememberSessionToken(token: string): void {
	transientSessionToken = token;
	trySetLocalStorage(TOKEN_KEY, token);
}

async function clearSessionToken(): Promise<void> {
	transientSessionToken = null;
	tryRemoveLocalStorage(TOKEN_KEY);
	if (isDesktop) await desktopClearSession();
}

type SessionLifecycleType = 'login' | 'logout';

function broadcastSessionLifecycle(type: SessionLifecycleType): void {
	if (typeof window === 'undefined') return;
	window.dispatchEvent(new Event(type === 'login' ? SESSION_STARTED_EVENT : SESSION_ENDED_EVENT));
	try {
		if (typeof BroadcastChannel === 'undefined') return;
		const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
		channel.postMessage({ type, sourceId: SESSION_SOURCE_ID });
		channel.close();
	} catch {
		// Other tabs will still observe localStorage credential changes when available.
	}
}

export interface SessionLifecycleListener {
	started?: () => void;
	ended?: () => void;
}

export function listenForSessionLifecycle(listener: SessionLifecycleListener): () => void {
	if (typeof window === 'undefined') return () => {};
	const onLocalStart = () => listener.started?.();
	const onLocalEnd = () => listener.ended?.();
	let lastRemoteLifecycle: { type: SessionLifecycleType; at: number } | null = null;
	const deliverRemoteLifecycle = (type: SessionLifecycleType) => {
		const timestamp = Date.now();
		// One remote credential change can surface as two storage keys plus a
		// BroadcastChannel message. They describe the same final session state.
		if (lastRemoteLifecycle?.type === type && timestamp - lastRemoteLifecycle.at < 250) return;
		lastRemoteLifecycle = { type, at: timestamp };
		advanceSessionGeneration();
		transientSessionToken = null;
		if (type === 'login') {
			resumeAccountLocalDataWrites();
			listener.started?.();
		} else listener.ended?.();
	};
	const onStorage = (event: StorageEvent) => {
		if (event.key !== TOKEN_KEY && event.key !== TEST_SESSION_KEY) return;
		if (event.newValue === null && event.oldValue !== null) deliverRemoteLifecycle('logout');
		else if (event.newValue !== null && event.newValue !== event.oldValue) deliverRemoteLifecycle('login');
	};
	let channel: BroadcastChannel | null = null;
	try {
		if (typeof BroadcastChannel !== 'undefined') {
			channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
			channel.addEventListener('message', (event) => {
				const message = event.data as { type?: unknown; sourceId?: unknown } | null;
				if (message?.sourceId === SESSION_SOURCE_ID) return;
				const type = message?.type;
				if (type === 'login' || type === 'logout') deliverRemoteLifecycle(type);
			});
		}
	} catch {
		channel = null;
	}
	window.addEventListener(SESSION_STARTED_EVENT, onLocalStart);
	window.addEventListener(SESSION_ENDED_EVENT, onLocalEnd);
	window.addEventListener('storage', onStorage);
	return () => {
		window.removeEventListener(SESSION_STARTED_EVENT, onLocalStart);
		window.removeEventListener(SESSION_ENDED_EVENT, onLocalEnd);
		window.removeEventListener('storage', onStorage);
		channel?.close();
	};
}

export function listenForSessionEnd(listener: () => void): () => void {
	return listenForSessionLifecycle({ ended: listener });
}

/** Native session state is already cleared; retire in-flight shared-page requests. */
export function handleDesktopSessionEnd(): void {
	advanceSessionGeneration();
	transientSessionToken = null;
	broadcastSessionLifecycle('logout');
}

async function endLocalSession(expectedGeneration?: number): Promise<void> {
	if (expectedGeneration !== undefined && expectedGeneration !== accountSessionGeneration) return;
	advanceSessionGeneration();
	const endedGeneration = accountSessionGeneration;
	logoutTestAccount();
	try {
		await clearSessionToken();
	} finally {
		await clearAccountLocalData();
		if (endedGeneration === accountSessionGeneration) broadcastSessionLifecycle('logout');
	}
}

async function handleUnauthorizedResponse(response: Response, requestGeneration: number): Promise<void> {
	if (response.status === 401) await endLocalSession(requestGeneration);
}

export class ApiError extends Error {
	constructor(
		message: string,
		public readonly status: number,
		public readonly code = 'INTERNAL_ERROR',
	) {
		super(message);
	}
}

function assertCurrentSession(generation: number): void {
	if (generation !== accountSessionGeneration)
		throw new ApiError('Request was cancelled because the session changed', 0, 'NETWORK_ERROR');
}

export const MAX_API_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;

export async function readBoundedJsonResponse<T>(
	response: Response,
	maxBytes = MAX_API_JSON_RESPONSE_BYTES,
): Promise<T> {
	const result = await readJsonBody(response, maxBytes);
	if (!result.ok) {
		throw new ApiError(
			result.tooLarge ? 'The server response exceeds the browser safety limit' : 'The server returned invalid JSON',
			502,
			'INTERNAL_ERROR',
		);
	}
	return result.value as T;
}

export type AiModel = 'deepseek-v4-flash' | 'deepseek-v4-pro' | 'kimi-k3';
export type AiAction = 'generate' | 'summarize' | 'polish' | 'rewrite' | 'chat' | 'calendar';

export const AI_MODEL_FALLBACK: AiModel[] = ['deepseek-v4-flash', 'deepseek-v4-pro', 'kimi-k3'];
const AI_MODELS_KEY = 'r2_ai_models';
const AI_MODEL_ACTION_PREFIX = 'r2_ai_model_';
export const MAX_STORED_AI_MODELS = 500;
export const MAX_AI_MODELS_STORAGE_CHARACTERS = 128 * 1024;

export function aiModelProvider(model: string): string {
	const value = model.trim().toLowerCase();
	if (/claude|anthropic/.test(value)) return 'anthropic';
	if (/deepseek/.test(value)) return 'deepseek';
	if (/gemini|google/.test(value)) return 'google';
	if (/kimi|moonshot/.test(value)) return 'moonshot';
	if (/gpt|openai|o[1-9]|codex|chatgpt/.test(value)) return 'openai';
	if (/grok|xai|x-ai/.test(value)) return 'xai';
	if (/llama|meta-llama|\bmeta\b/.test(value)) return 'meta';
	if (/mistral|mixtral|codestral|pixtral|ministral/.test(value)) return 'mistral';
	if (/qwen|qwq|tongyi|dashscope/.test(value)) return 'qwen';
	if (/command-r|cohere|c4ai/.test(value)) return 'cohere';
	if (/sonar|perplexity/.test(value)) return 'perplexity';
	if (/phi-|wizardlm|microsoft|azure/.test(value)) return 'microsoft';
	if (/nova|amazon|bedrock|titan/.test(value)) return 'amazon';
	if (/glm|zhipu|chatglm/.test(value)) return 'zhipu';
	if (/minimax|abab|m1-/.test(value)) return 'minimax';
	if (/\byi-|01-ai|yi-lightning|yi-large/.test(value)) return 'yi';
	if (/baichuan/.test(value)) return 'baichuan';
	return value.split(/[\/:._-]/, 1)[0] || 'other';
}

/** Keep provider groups together without changing provider or model priority. */
export function groupAiModelsByProvider(models: string[]): string[] {
	const unique = [...new Set(models.map((model) => model.trim()).filter(Boolean))];
	const groups = new Map<string, string[]>();
	for (const model of unique) {
		const provider = aiModelProvider(model);
		const group = groups.get(provider) ?? [];
		group.push(model);
		groups.set(provider, group);
	}
	return [...groups.values()].flat();
}

export function availableAiModels(): string[] {
	try {
		const raw = tryGetLocalStorage(AI_MODELS_KEY);
		if (raw === null) return [...AI_MODEL_FALLBACK];
		if (raw.length > MAX_AI_MODELS_STORAGE_CHARACTERS) {
			tryRemoveLocalStorage(AI_MODELS_KEY);
			return [...AI_MODEL_FALLBACK];
		}
		const stored = JSON.parse(raw) as unknown;
		if (!Array.isArray(stored) || stored.length > MAX_STORED_AI_MODELS) {
			tryRemoveLocalStorage(AI_MODELS_KEY);
			return [...AI_MODEL_FALLBACK];
		}
		const models = Array.isArray(stored)
			? stored
					.slice(0, MAX_STORED_AI_MODELS)
					.filter((item): item is string => typeof item === 'string' && validModelId(item.trim()))
			: [];
		return groupAiModelsByProvider(models);
	} catch {
		tryRemoveLocalStorage(AI_MODELS_KEY);
		return [...AI_MODEL_FALLBACK];
	}
}

export function saveAvailableAiModels(models: string[]): void {
	const serialized = JSON.stringify(
		groupAiModelsByProvider(models)
			.filter((model) => validModelId(model))
			.slice(0, MAX_STORED_AI_MODELS),
	);
	if (serialized.length <= MAX_AI_MODELS_STORAGE_CHARACTERS) trySetLocalStorage(AI_MODELS_KEY, serialized);
	else tryRemoveLocalStorage(AI_MODELS_KEY);
}

export function aiModelForAction(action: AiAction): string {
	const stored = tryGetLocalStorage(`${AI_MODEL_ACTION_PREFIX}${action}`)?.trim() ?? '';
	return validModelId(stored) ? stored : AI_MODEL_FALLBACK[0];
}

export function saveAiModelForAction(action: AiAction, model: string): void {
	const value = model.trim();
	if (validModelId(value)) {
		trySetLocalStorage(`${AI_MODEL_ACTION_PREFIX}${action}`, value);
	}
}

export type AiChatMode = 'edit' | 'ask';

const AI_CHAT_MODE_KEY = 'r2_ai_chat_mode';

/** Persisted chat panel permission: edit may propose edits, ask is read-only. */
export function aiChatMode(): AiChatMode {
	return tryGetLocalStorage(AI_CHAT_MODE_KEY) === 'ask' ? 'ask' : 'edit';
}

export function saveAiChatMode(mode: AiChatMode): void {
	trySetLocalStorage(AI_CHAT_MODE_KEY, mode === 'ask' ? 'ask' : 'edit');
}

export interface AiRequest {
	model: string;
	action: AiAction;
	text: string;
	instruction?: string;
	/** Chat panel permission: ask is read-only Q&A, edit allows proposing Markdown edits. */
	mode?: 'ask' | 'edit';
	context?: string;
	/** Unnumbered Markdown used for exact search/replace patches in chat edit mode. */
	editableContext?: string;
	noteId?: string;
	conversationId?: string;
	contextKey?: string;
	contextLabel?: string;
	thinking?: string;
}

export const MAX_AI_TEXT_CHARACTERS = 120_000;
export const MAX_AI_CONTEXT_CHARACTERS = 100_000;
export const MAX_AI_REQUEST_BYTES = 384 * 1024;

export function serializeAiRequest(request: AiRequest): string {
	if (request.text.length > MAX_AI_TEXT_CHARACTERS)
		throw new ApiError(`AI input exceeds the ${MAX_AI_TEXT_CHARACTERS}-character limit`, 413, 'PAYLOAD_TOO_LARGE');
	if (
		(request.context?.length ?? 0) > MAX_AI_CONTEXT_CHARACTERS ||
		(request.editableContext?.length ?? 0) > MAX_AI_CONTEXT_CHARACTERS
	)
		throw new ApiError(`AI context exceeds the ${MAX_AI_CONTEXT_CHARACTERS}-character limit`, 413, 'PAYLOAD_TOO_LARGE');
	const serialized = JSON.stringify(request);
	if (new TextEncoder().encode(serialized).byteLength > MAX_AI_REQUEST_BYTES)
		throw new ApiError('AI request exceeds the safe request-size limit', 413, 'PAYLOAD_TOO_LARGE');
	return serialized;
}

export interface NoteChatMessage {
	role: 'user' | 'assistant';
	content: string;
	/** Optional model trace/status captured with the assistant turn. */
	thinking?: string;
}

export interface NoteChatChange {
	from: number;
	to: number;
	original: string;
	generated: string;
	status?: 'active' | 'reverted';
	updatedAt: string;
}

export interface NoteChatSession {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	contextKey: string;
	contextLabel: string;
	messages: NoteChatMessage[];
	/** Only the most recent AI change is retained for one-click safe revert. */
	latestChange?: NoteChatChange;
}

function authHeaders(headers?: HeadersInit): Headers {
	const result = new Headers(headers);
	if (isTestSession()) return result;
	const token = currentSessionToken();
	if (isSessionToken(token)) result.set('Authorization', `Bearer ${token}`);
	return result;
}

function networkErrorMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error ?? '');
	if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) {
		return 'Network request failed. Check your connection and try again.';
	}
	return message || 'Request failed';
}

export function isTransientHttpStatus(status: number): boolean {
	return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

export function responseRetryDelay(headers: Headers, fallbackMs: number, now = Date.now()): number {
	const value = headers.get('Retry-After')?.trim() ?? '';
	let delay = fallbackMs;
	if (/^\d+$/.test(value)) delay = Number(value) * 1_000;
	else if (value) {
		const retryAt = Date.parse(value);
		if (Number.isFinite(retryAt)) delay = Math.max(0, retryAt - now);
	}
	return Math.max(0, Math.min(10_000, Math.round(delay)));
}

function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new ApiError('Request was cancelled', 0, 'NETWORK_ERROR'));
	return new Promise((resolve, reject) => {
		const done = () => {
			signal?.removeEventListener('abort', abort);
			resolve();
		};
		const timeout = window.setTimeout(done, delayMs);
		const abort = () => {
			window.clearTimeout(timeout);
			signal?.removeEventListener('abort', abort);
			reject(new ApiError('Request was cancelled', 0, 'NETWORK_ERROR'));
		};
		signal?.addEventListener('abort', abort, { once: true });
	});
}

async function requestFrom<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
	if (isTestSession()) throw new ApiError('The local test account cannot access the backend server.', 403, 'FORBIDDEN');
	const method = (init.method ?? 'GET').toUpperCase();
	const retryable = method === 'GET' || method === 'HEAD';
	const attempts = retryable ? 3 : 1;
	const requestGeneration = accountSessionGeneration;
	const requestHeaders = authHeaders(init.headers);
	let lastError: unknown;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		assertCurrentSession(requestGeneration);
		let retryDelay = 350 * (attempt + 1);
		const request = sessionRequestController(init.signal ?? undefined, 25_000);
		try {
			const response = await platformFetch(`${base}/api/v1${path}`, {
				...init,
				headers: requestHeaders,
				credentials: 'include',
				signal: request.signal,
			});
			assertCurrentSession(requestGeneration);
			retryDelay = responseRetryDelay(response.headers, retryDelay);
			let payload: unknown;
			try {
				payload = await readBoundedJsonResponse(response);
			} catch (error) {
				if (response.ok) throw error;
				// Proxies can return HTML or an empty body; HTTP status still owns
				// authentication and retry policy in that case.
				throw new ApiError(response.statusText || 'Request failed', response.status);
			}
			assertCurrentSession(requestGeneration);
			if (!response.ok || (isRecord(payload) && payload.ok === false)) {
				const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
				throw new ApiError(
					typeof error?.message === 'string' ? error.message : response.statusText || 'Request failed',
					response.status,
					typeof error?.code === 'string' ? error.code : undefined,
				);
			}
			if (!isRecord(payload) || payload.ok !== true || !('data' in payload))
				throw new ApiError('The server returned an invalid API response', 502);
			return payload.data as T;
		} catch (error) {
			if (error instanceof DesktopError)
				error = new ApiError(error.message, error.status, error.status === 0 ? 'NETWORK_ERROR' : undefined);
			lastError = error;
			assertCurrentSession(requestGeneration);
			if (error instanceof ApiError && error.status === 401 && path !== '/auth/login') {
				await endLocalSession(requestGeneration);
				throw error;
			}
			if (init.signal?.aborted) throw new ApiError('Request was cancelled', 0, 'NETWORK_ERROR');
			if (request.signal.aborted) throw new ApiError('Request timed out', 0, 'NETWORK_ERROR');
			const aborted = error instanceof DOMException && error.name === 'AbortError';
			const network =
				aborted ||
				(error instanceof ApiError && error.status === 0 && error.code === 'NETWORK_ERROR') ||
				error instanceof TypeError ||
				(error instanceof Error && /failed to fetch|networkerror|load failed/i.test(error.message));
			const transientStatus = error instanceof ApiError && isTransientHttpStatus(error.status);
			if ((!network && !transientStatus) || attempt === attempts - 1) {
				if (error instanceof ApiError) throw error;
				throw new ApiError(networkErrorMessage(error), 0, 'NETWORK_ERROR');
			}
			await abortableDelay(retryDelay, request.signal);
		} finally {
			request.cleanup();
		}
	}
	throw lastError instanceof ApiError ? lastError : new ApiError(networkErrorMessage(lastError), 0, 'NETWORK_ERROR');
}

function request<T>(path: string, init: RequestInit = {}): Promise<T> {
	return requestFrom(API_BASE, path, init);
}

function notesRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
	return requestFrom(notesApiBase, `/notes${path}`, init);
}

export function previewResponseExceedsLimit(headers: Headers, maxBytes: number): boolean {
	const contentLength = Number(headers.get('Content-Length') ?? 0);
	if (Number.isFinite(contentLength) && contentLength > maxBytes) return true;
	const contentRange = headers.get('Content-Range')?.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
	const total = Number(contentRange?.[1] ?? 0);
	return Number.isFinite(total) && total > maxBytes;
}

export const MAX_BUFFERED_DOWNLOAD_BYTES = 256 * 1024 * 1024;

/** Consume a response incrementally so a missing/false Content-Length cannot force an unbounded Blob allocation. */
export async function readBoundedResponseBlob(
	response: Response,
	maxBytes: number,
	tooLargeMessage = 'This file is too large to buffer in this browser',
): Promise<Blob> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes must be a positive safe integer');
	const contentLength = Number(response.headers.get('Content-Length') ?? 0);
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		try {
			await response.body?.cancel();
		} catch {
			// Reject by the declared size even if the underlying stream cannot be cancelled.
		}
		throw new ApiError(tooLargeMessage, 413);
	}
	if (!response.body) {
		const blob = await response.blob();
		if (blob.size > maxBytes) throw new ApiError(tooLargeMessage, 413);
		return blob;
	}
	const reader = response.body.getReader();
	const chunks: ArrayBuffer[] = [];
	let size = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > maxBytes) {
				try {
					await reader.cancel();
				} catch {
					// Preserve the stable payload-too-large error classification.
				}
				throw new ApiError(tooLargeMessage, 413);
			}
			const copy = new Uint8Array(chunk.value.byteLength);
			copy.set(chunk.value);
			chunks.push(copy.buffer);
		}
	} finally {
		reader.releaseLock();
	}
	return new Blob(chunks, { type: response.headers.get('Content-Type') ?? '' });
}

export const MAX_AI_STREAM_BUFFER_CHARACTERS = 256 * 1024;
export const MAX_AI_STREAM_OUTPUT_CHARACTERS = 2 * 1024 * 1024;

function localResult<T>(operation: () => T | PromiseLike<T>): Promise<T> {
	return Promise.resolve().then(operation);
}

export const api = {
	async login(username: string, password: string): Promise<void> {
		if (isTestAccountUsername(username)) {
			if (password !== TEST_ACCOUNT_PASSWORD)
				throw new ApiError('Invalid test account credentials', 401, 'UNAUTHORIZED');
			resumeAccountLocalDataWrites();
			if (!loginTestAccount(username, password))
				throw new ApiError('Unable to initialize the local test account', 500, 'INTERNAL_ERROR');
			advanceSessionGeneration();
			await clearSessionToken();
			broadcastSessionLifecycle('login');
			return;
		}
		logoutTestAccount();
		if (isDesktop) {
			await desktopLogin(username, password);
			resumeAccountLocalDataWrites();
			advanceSessionGeneration();
			broadcastSessionLifecycle('login');
			return;
		}
		const result = await request<{ token: string; expiresAt: string }>('/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password }),
		});
		if (!isSessionToken(result.token) || !Number.isFinite(Date.parse(result.expiresAt))) {
			throw new ApiError('The server returned an invalid session', 502);
		}
		resumeAccountLocalDataWrites();
		advanceSessionGeneration();
		rememberSessionToken(result.token);
		broadcastSessionLifecycle('login');
	},
	async logout(): Promise<void> {
		const generation = accountSessionGeneration;
		const localOnly = isTestSession();
		try {
			if (!localOnly) await request('/auth/logout', { method: 'POST' });
		} finally {
			await endLocalSession(generation);
		}
	},
	listFiles(path: string): Promise<FileListing> {
		if (isTestSession()) return localResult(() => localTestApi.listFiles(path));
		return request(`/fs?path=${encodeURIComponent(path)}`);
	},
	fileInfo(path: string): Promise<{ downloadUrl: string; contentType: string; size: number; etag: string }> {
		if (isTestSession())
			return localResult(() => localTestApi.fileInfo(path)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'File not found')
					throw new ApiError(error.message, 404, 'NOT_FOUND');
				throw error;
			});
		return request(`/fs/content?path=${encodeURIComponent(path)}`);
	},
	async previewFile(path: string, etag?: string, maxBytes = 100 * 1024, signal?: AbortSignal): Promise<Blob> {
		if (signal?.aborted) throw new ApiError('Request was cancelled', 0, 'NETWORK_ERROR');
		if (isTestSession()) return localTestApi.previewFile(path);
		const previewLimit = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : 100 * 1024;
		const shouldCache = previewLimit <= 2 * 1024 * 1024;
		const generation = accountSessionGeneration;
		let cache: Cache | null = null;
		if (shouldCache && typeof caches !== 'undefined') {
			try {
				cache = await caches.open(FILE_PREVIEW_CACHE_NAME);
			} catch {
				// Preview caching is an optional optimization.
			}
		}
		assertCurrentSession(generation);
		const cacheKey = new Request(`${location.origin}/__r2_preview__/${encodeURIComponent(path)}`);
		let cached: Response | undefined;
		try {
			cached = await cache?.match(cacheKey);
		} catch {
			// Continue with the network when browser cache storage is unavailable.
		}
		if (cached && (!etag || cached.headers.get('X-R2-ETag') === etag)) {
			let blob: Blob;
			try {
				blob = await readBoundedResponseBlob(cached, previewLimit, 'This cached file is too large to preview');
			} catch (error) {
				try {
					await cache?.delete(cacheKey);
				} catch {
					// Cache removal remains best effort.
				}
				throw error;
			}
			if (signal?.aborted) throw new ApiError('Request was cancelled', 0, 'NETWORK_ERROR');
			if (generation !== accountSessionGeneration)
				throw new ApiError('Request was cancelled because the session changed', 0, 'NETWORK_ERROR');
			return blob;
		}
		const request = sessionRequestController(signal, 30_000);
		try {
			const response = await platformFetch(
				`${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}&download=1`,
				{
					// Request one byte beyond the preview budget so an absent total in
					// Content-Range still lets the client detect a truncated preview.
					headers: authHeaders({ Range: `bytes=0-${previewLimit}` }),
					credentials: 'include',
					signal: request.signal,
				},
			);
			if (!response.ok) {
				await handleUnauthorizedResponse(response, generation);
				try {
					await response.body?.cancel();
				} catch {
					// Error bodies are diagnostic only and must not keep the request alive.
				}
				throw new ApiError('Preview failed', response.status);
			}
			if (previewResponseExceedsLimit(response.headers, previewLimit)) {
				await response.body?.cancel();
				throw new ApiError('This file is too large to preview', 413);
			}
			const blob = await readBoundedResponseBlob(response, previewLimit, 'This file is too large to preview');
			assertCurrentSession(generation);
			const headers = new Headers(response.headers);
			if (etag) headers.set('X-R2-ETag', etag);
			if (cache && !request.signal.aborted) {
				try {
					await cache.put(cacheKey, new Response(blob, { headers }));
				} catch {
					// A quota or policy failure must not turn a successful preview into an error.
				}
			}
			return blob;
		} catch (error) {
			if (request.signal.aborted) throw new ApiError('Preview was cancelled or timed out', 0, 'NETWORK_ERROR');
			throw error;
		} finally {
			request.cleanup();
		}
	},
	async clearFilePreview(path: string): Promise<void> {
		if (isTestSession()) return;
		try {
			const cache = await caches.open(FILE_PREVIEW_CACHE_NAME);
			await cache.delete(new Request(`${location.origin}/__r2_preview__/${encodeURIComponent(path)}`));
		} catch {
			// Saving succeeded; cache invalidation remains best effort.
		}
	},
	async saveTextFile(path: string, content: string, contentType: string, etag?: string): Promise<string> {
		if (isTestSession()) {
			try {
				return localTestApi.saveTextFile(path, content, contentType, etag);
			} catch (error) {
				if (error instanceof Error && error.message === 'File changed in another session')
					throw new ApiError(error.message, 412, 'CONFLICT');
				throw error;
			}
		}
		const generation = accountSessionGeneration;
		const request = sessionRequestController(undefined, 30_000);
		const headers = new Headers({ 'Content-Type': contentType || 'text/plain; charset=utf-8' });
		headers.set(etag ? 'If-Match' : 'If-None-Match', etag ?? '*');
		try {
			const response = await platformFetch(`${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}`, {
				method: 'PUT',
				headers: authHeaders(headers),
				credentials: 'include',
				body: content,
				signal: request.signal,
			});
			if (!response.ok) {
				await handleUnauthorizedResponse(response, generation);
				try {
					await response.body?.cancel();
				} catch {
					// Preserve the HTTP failure classification.
				}
				throw new ApiError('Save failed', response.status);
			}
			assertCurrentSession(generation);
			let committedEtag = response.headers.get('ETag');
			const payload = await readBoundedJsonResponse<ApiResponse<{ etag?: string }>>(response);
			if (payload.ok && typeof payload.data.etag === 'string') committedEtag = payload.data.etag;
			if (!committedEtag) throw new ApiError('The server did not return the saved file version', 502);
			await this.clearFilePreview(path);
			return committedEtag;
		} catch (error) {
			if (request.signal.aborted) throw new ApiError('Save was cancelled or timed out', 0, 'NETWORK_ERROR');
			throw error;
		} finally {
			request.cleanup();
		}
	},
	async download(path: string): Promise<void> {
		if (isTestSession()) {
			localTestApi.download(path);
			return;
		}
		if (isDesktop) {
			const generation = accountSessionGeneration;
			const request = sessionRequestController(undefined, 30 * 60_000);
			try {
				await desktopDownload(
					`${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}&download=1`,
					path.split('/').at(-1) ?? 'download',
					request.signal,
				);
				assertCurrentSession(generation);
			} catch (error) {
				if (error instanceof DesktopError && error.status === 401) await endLocalSession(generation);
				throw error;
			} finally {
				request.cleanup();
			}
			return;
		}
		const generation = accountSessionGeneration;
		const request = sessionRequestController(undefined, 120_000);
		let blob: Blob;
		try {
			const response = await platformFetch(
				`${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}&download=1`,
				{
					headers: authHeaders(),
					credentials: 'include',
					signal: request.signal,
				},
			);
			if (!response.ok) {
				await handleUnauthorizedResponse(response, generation);
				try {
					await response.body?.cancel();
				} catch {
					// Preserve the HTTP failure classification.
				}
				throw new ApiError('Download failed', response.status);
			}
			assertCurrentSession(generation);
			blob = await readBoundedResponseBlob(
				response,
				MAX_BUFFERED_DOWNLOAD_BYTES,
				'This file is too large to download safely in this browser',
			);
			assertCurrentSession(generation);
		} catch (error) {
			if (request.signal.aborted) throw new ApiError('Download was cancelled or timed out', 0, 'NETWORK_ERROR');
			throw error;
		} finally {
			request.cleanup();
		}
		const objectUrl = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = objectUrl;
		anchor.download = path.split('/').at(-1) ?? 'download';
		anchor.hidden = true;
		document.body.append(anchor);
		try {
			anchor.click();
		} catch (error) {
			anchor.remove();
			URL.revokeObjectURL(objectUrl);
			throw error;
		}
		setTimeout(() => {
			anchor.remove();
			URL.revokeObjectURL(objectUrl);
		}, 1_000);
	},
	upload(path: string, file: File, onProgress: (progress: number) => void, expectedEtag?: string): Promise<void> {
		if (isTestSession()) {
			return localTestApi.upload(path, file, expectedEtag).then(() => onProgress(1));
		}
		const generation = accountSessionGeneration;
		if (isDesktop) {
			const request = sessionRequestController(undefined, 30 * 60_000);
			const headers = new Headers({ 'Content-Type': file.type || 'application/octet-stream' });
			headers.set(expectedEtag ? 'If-Match' : 'If-None-Match', expectedEtag ?? '*');
			return desktopUpload(
				`${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}`,
				file,
				headers,
				onProgress,
				request.signal,
			)
				.then(() => assertCurrentSession(generation))
				.catch(async (error: unknown) => {
					if (error instanceof DesktopError && error.status === 401) await endLocalSession(generation);
					throw error;
				})
				.finally(request.cleanup);
		}
		return new Promise((resolve, reject) => {
			const request = sessionRequestController(undefined, 120_000);
			const xhr = new XMLHttpRequest();
			let settled = false;
			const finish = (callback: () => void) => {
				if (settled) return;
				settled = true;
				request.signal.removeEventListener('abort', abortUpload);
				request.cleanup();
				callback();
			};
			const abortUpload = () => xhr.abort();
			xhr.open('PUT', `${API_BASE}/api/v1/fs/content?path=${encodeURIComponent(path)}`);
			xhr.withCredentials = true;
			xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
			xhr.setRequestHeader(expectedEtag ? 'If-Match' : 'If-None-Match', expectedEtag ?? '*');
			const token = currentSessionToken();
			if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
			xhr.upload.addEventListener('progress', (event) =>
				onProgress(event.lengthComputable ? event.loaded / event.total : 0),
			);
			xhr.addEventListener('load', () => {
				if (xhr.status >= 200 && xhr.status < 300) {
					try {
						assertCurrentSession(generation);
						finish(resolve);
					} catch (error) {
						finish(() => reject(error));
					}
					return;
				}
				if (settled) return;
				settled = true;
				request.signal.removeEventListener('abort', abortUpload);
				request.cleanup();
				void (async () => {
					if (xhr.status === 401) await endLocalSession(generation);
					reject(new ApiError('Upload failed', xhr.status));
				})();
			});
			xhr.addEventListener('error', () => finish(() => reject(new ApiError('Network error', 0))));
			xhr.addEventListener('abort', () =>
				finish(() => reject(new ApiError('Upload was cancelled or timed out', 0, 'NETWORK_ERROR'))),
			);
			request.signal.addEventListener('abort', abortUpload, { once: true });
			try {
				xhr.send(file);
			} catch (error) {
				finish(() => reject(error));
			}
		});
	},
	mkdir(path: string): Promise<unknown> {
		if (isTestSession()) return localResult(() => localTestApi.mkdir(path));
		return request('/fs/mkdir', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ path }),
		});
	},
	move(from: string, to: string, expectedEtag?: string, overwrite = false): Promise<unknown> {
		if (isTestSession()) return localResult(() => localTestApi.move(from, to, expectedEtag, overwrite));
		return request('/fs/move', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(expectedEtag ? { 'If-Match': expectedEtag } : {}) },
			body: JSON.stringify({ from, to, overwrite }),
		});
	},
	deleteFile(path: string, expectedEtag?: string): Promise<unknown> {
		if (isTestSession())
			return localResult(() => localTestApi.deleteFile(path, expectedEtag)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'File not found')
					throw new ApiError(error.message, 404, 'NOT_FOUND');
				if (error instanceof Error && error.message === 'File changed in another session')
					throw new ApiError(error.message, 412, 'CONFLICT');
				throw error;
			});
		return request(`/fs?path=${encodeURIComponent(path)}`, {
			method: 'DELETE',
			headers: expectedEtag ? { 'If-Match': expectedEtag } : undefined,
		});
	},
	calendars(): Promise<CalendarSummary[]> {
		if (isTestSession()) return localResult(() => localTestApi.calendars());
		return request('/calendars');
	},
	events(calendarId: string, from: string, to: string, signal?: AbortSignal): Promise<CalendarEvent[]> {
		if (isTestSession()) return localResult(() => localTestApi.events(calendarId, from, to));
		return request(
			`/calendars/${encodeURIComponent(calendarId)}/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
			{ signal },
		);
	},
	putEvent(calendarId: string, event: Partial<CalendarEvent> & { resourceName?: string }): Promise<CalendarEvent> {
		if (isTestSession())
			return localResult(() => localTestApi.putEvent(calendarId, event)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'Calendar event changed in another session')
					throw new ApiError(error.message, 412, 'CONFLICT');
				if (error instanceof Error && error.message === 'Calendar resource UID does not match')
					throw new ApiError(error.message, 409, 'CONFLICT');
				throw error;
			});
		return request(`/calendars/${encodeURIComponent(calendarId)}/events`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(event),
		});
	},
	deleteEvent(calendarId: string, uid: string, etag?: string, resourceName?: string): Promise<unknown> {
		if (isTestSession())
			return localResult(() => localTestApi.deleteEvent(calendarId, uid, etag, resourceName)).catch(
				(error: unknown) => {
					if (error instanceof Error && error.message === 'Calendar event changed in another session')
						throw new ApiError(error.message, 412, 'CONFLICT');
					if (error instanceof Error && error.message === 'Calendar event not found')
						throw new ApiError(error.message, 404, 'NOT_FOUND');
					if (error instanceof Error && error.message === 'Calendar resource UID does not match')
						throw new ApiError(error.message, 409, 'CONFLICT');
					throw error;
				},
			);
		const resource = resourceName ? `?resourceName=${encodeURIComponent(resourceName)}` : '';
		return request(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(uid)}${resource}`, {
			method: 'DELETE',
			headers: etag ? { 'If-Match': etag } : undefined,
		});
	},
	devices(): Promise<DeviceSession[]> {
		if (isTestSession()) return Promise.resolve([]);
		return request('/auth/devices');
	},
	async deleteDevice(id: string): Promise<{ deleted: boolean; current: boolean }> {
		if (isTestSession()) return Promise.resolve({ deleted: false, current: false });
		const result = await request<{ deleted: boolean; current: boolean }>(`/auth/devices/${encodeURIComponent(id)}`, {
			method: 'DELETE',
		});
		if (result.current) await clearSessionToken();
		return result;
	},
	notes(
		page = 1,
		archived = false,
		folderId?: string | null,
		options: { limit?: number; content?: boolean } = {},
	): Promise<NotePage> {
		if (isTestSession())
			return localResult(() =>
				localTestApi.notes(page, archived, folderId, options.limit ?? 50, options.content !== false),
			);
		const folder = folderId === null ? '&folder=root' : folderId ? `&folder=${encodeURIComponent(folderId)}` : '';
		const pageSize = Math.min(50, Math.max(1, options.limit ?? 50));
		const content = options.content === false ? '&content=0' : '';
		return notesRequest(`?page=${page}&limit=${pageSize}&archived=${archived ? '1' : '0'}${folder}${content}`);
	},
	async searchNotes(query: string, page = 1, signal?: AbortSignal): Promise<NoteSearchPage> {
		const value = query.trim();
		if (!validNoteSearchQuery(value) || !Number.isSafeInteger(page) || page < 1)
			throw new ApiError('Invalid note search', 400, 'BAD_REQUEST');
		if (signal?.aborted) throw new ApiError('Search cancelled', 0, 'NETWORK_ERROR');
		if (isTestSession()) return localTestApi.searchNotes(value, page);
		const result = await notesRequest<unknown>('/search', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: value, page }),
			signal,
		});
		if (!isNoteSearchPage(result, page)) throw new ApiError('Invalid search results', 502);
		return result;
	},
	notesByTitle(title: string, page = 1): Promise<NotePage> {
		const value = title.trim();
		if (isTestSession()) return localResult(() => localTestApi.notes(page, false, undefined, 50, false, value));
		return notesRequest(`?page=${page}&limit=50&archived=0&content=0&title=${encodeURIComponent(value)}`);
	},
	getNote(id: string): Promise<Note> {
		if (isTestSession()) return localResult(() => localTestApi.getNote(id));
		return notesRequest(`/${encodeURIComponent(id)}`);
	},
	noteFolders(): Promise<NoteFolder[]> {
		if (isTestSession()) return localResult(() => localTestApi.noteFolders());
		return notesRequest('/folders');
	},
	createNoteFolder(name: string, parentId: string | null = null): Promise<NoteFolder> {
		if (isTestSession()) return localResult(() => localTestApi.createNoteFolder(name, parentId));
		return notesRequest('/folders', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, parentId }),
		});
	},
	updateNoteFolder(
		id: string,
		changes: { name?: string; parentId?: string | null },
		expectedUpdatedAt: string,
	): Promise<NoteFolder> {
		if (isTestSession())
			return localResult(() => localTestApi.updateNoteFolder(id, changes, expectedUpdatedAt)).catch(
				(error: unknown) => {
					if (error instanceof Error && error.message === 'Note folder changed in another session')
						throw new ApiError(error.message, 409, 'CONFLICT');
					throw error;
				},
			);
		return notesRequest(`/folders/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...changes, expectedUpdatedAt }),
		});
	},
	deleteNoteFolder(id: string, expectedUpdatedAt: string): Promise<{ deleted: boolean }> {
		if (isTestSession())
			return localResult(() => localTestApi.deleteNoteFolder(id, expectedUpdatedAt)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'Note folder changed in another session')
					throw new ApiError(error.message, 409, 'CONFLICT');
				throw error;
			});
		return notesRequest(`/folders/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			headers: { 'If-Match': JSON.stringify(expectedUpdatedAt) },
		});
	},
	async bookmarks(): Promise<BookmarkHub | null> {
		if (isTestSession()) return localTestApi.bookmarks();
		try {
			return await request<BookmarkHub>('/bookmarks');
		} catch (error) {
			if (error instanceof ApiError && error.status === 404) return null;
			throw error;
		}
	},
	createNote(title: string, content = '', folderId?: string | null, id?: string): Promise<Note> {
		const body: NoteMutationRequest = {
			title,
			content,
			...(folderId ? { folderId } : {}),
			...(id ? { id } : {}),
		};
		if (!noteMutationRequestFits(body))
			return Promise.reject(new ApiError('The note is too large to save', 413, 'PAYLOAD_TOO_LARGE'));
		if (isTestSession()) return localResult(() => localTestApi.createNote(title, content, folderId, id));
		return notesRequest('', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
	},
	updateNote(
		id: string,
		changes: Partial<Pick<Note, 'title' | 'content' | 'pinned' | 'archived' | 'folderId'>>,
		expectedUpdatedAt?: string,
	): Promise<Note> {
		const body: NoteMutationRequest = { ...changes, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) };
		if (!noteMutationRequestFits(body))
			return Promise.reject(new ApiError('The note is too large to save', 413, 'PAYLOAD_TOO_LARGE'));
		if (isTestSession())
			return localResult(() => localTestApi.updateNote(id, changes, expectedUpdatedAt)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'Note changed in another session')
					throw new ApiError(error.message, 409, 'CONFLICT');
				throw error;
			});
		return notesRequest(`/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
	},
	deleteNote(id: string, expectedUpdatedAt: string): Promise<{ deleted: boolean }> {
		if (isTestSession())
			return localResult(() => localTestApi.deleteNote(id, expectedUpdatedAt)).catch((error: unknown) => {
				if (error instanceof Error && error.message === 'Note changed in another session')
					throw new ApiError(error.message, 409, 'CONFLICT');
				if (error instanceof Error && error.message === 'Note not found')
					throw new ApiError(error.message, 404, 'NOT_FOUND');
				throw error;
			});
		return notesRequest(`/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			headers: { 'If-Match': JSON.stringify(expectedUpdatedAt) },
		});
	},
	async ai(request: AiRequest, onToken: (token: string) => void, signal?: AbortSignal): Promise<void> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		const body = serializeAiRequest(request);
		const generation = accountSessionGeneration;
		const lifecycle = sessionRequestController(signal, 120_000);
		try {
			const response = await platformFetch(`${notesApiBase}/api/v1/ai`, {
				method: 'POST',
				headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
				credentials: 'include',
				signal: lifecycle.signal,
				body,
			});
			assertCurrentSession(generation);
			if (!response.ok || !response.body) {
				await handleUnauthorizedResponse(response, generation);
				let message = response.statusText || 'AI request failed';
				try {
					const payload = await readBoundedJsonResponse<ApiResponse<unknown>>(response, 1024 * 1024);
					if (!payload.ok) message = payload.error.message;
				} catch {
					try {
						await response.body?.cancel();
					} catch {
						// Preserve the HTTP failure classification.
					}
				}
				throw new ApiError(message, response.status);
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			let outputCharacters = 0;
			let streamDone = false;
			try {
				while (true) {
					const chunk = await reader.read();
					assertCurrentSession(generation);
					streamDone = chunk.done;
					buffer += decoder.decode(chunk.value, { stream: !chunk.done });
					const extracted = extractSseFrames(buffer, chunk.done);
					buffer = extracted.remainder;
					if (
						buffer.length > MAX_AI_STREAM_BUFFER_CHARACTERS ||
						extracted.frames.some((frame) => frame.length > MAX_AI_STREAM_BUFFER_CHARACTERS)
					)
						throw new ApiError('AI stream response frame is too large', 502);
					for (const event of extracted.frames) {
						const frame = parseAiSseFrame(event);
						if (frame.kind === 'done') return;
						if (frame.kind !== 'token') continue;
						const { token } = frame;
						outputCharacters += token.length;
						if (outputCharacters > MAX_AI_STREAM_OUTPUT_CHARACTERS)
							throw new ApiError('AI stream response is too large', 502);
						onToken(token);
					}
					if (chunk.done) break;
				}
			} finally {
				if (!streamDone) {
					try {
						await reader.cancel();
					} catch {
						// The network may already have closed while aborting or rejecting a frame.
					}
				}
				reader.releaseLock();
			}
		} catch (error) {
			if (lifecycle.signal.aborted) throw new ApiError('AI request was cancelled or timed out', 0, 'NETWORK_ERROR');
			throw error;
		} finally {
			lifecycle.cleanup();
		}
	},
	async aiModels(): Promise<string[]> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		const result = await requestFrom<{ models: string[] }>(notesApiBase, '/ai?resource=models');
		return result.models;
	},
	async noteAiChats(noteId: string): Promise<NoteChatSession[]> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		const result = await requestFrom<{ chats: NoteChatSession[] }>(
			notesApiBase,
			`/ai?resource=chats&noteId=${encodeURIComponent(noteId)}`,
		);
		return result.chats;
	},
	async renameNoteAiChat(noteId: string, chatId: string, title: string): Promise<NoteChatSession> {
		return this.updateNoteAiChat(noteId, chatId, { title });
	},
	async updateNoteAiChat(
		noteId: string,
		chatId: string,
		changes: Partial<Pick<NoteChatSession, 'title' | 'messages'>> & { latestChange?: NoteChatChange | null },
	): Promise<NoteChatSession> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		const result = await requestFrom<{ chat: NoteChatSession }>(
			notesApiBase,
			`/ai?resource=chats&noteId=${encodeURIComponent(noteId)}&chatId=${encodeURIComponent(chatId)}`,
			{
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(changes),
			},
		);
		return result.chat;
	},
	async saveNoteAiChat(noteId: string, chat: NoteChatSession): Promise<NoteChatSession> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		const result = await requestFrom<{ chat: NoteChatSession }>(
			notesApiBase,
			`/ai?resource=chats&noteId=${encodeURIComponent(noteId)}&chatId=${encodeURIComponent(chat.id)}`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ chat }),
			},
		);
		return result.chat;
	},
	async deleteNoteAiChat(noteId: string, chatId: string): Promise<void> {
		if (isTestSession()) throw new ApiError('AI is disabled for the local test account.', 403, 'FORBIDDEN');
		await requestFrom<{ chat: null }>(
			notesApiBase,
			`/ai?resource=chats&noteId=${encodeURIComponent(noteId)}&chatId=${encodeURIComponent(chatId)}`,
			{ method: 'DELETE' },
		);
	},
};

export function hasSession(): boolean {
	return isTestSession() || (isDesktop ? desktopHasSession() : isSessionToken(currentSessionToken()));
}
