import type { ApiErrorCode, ApiFailure, ApiSuccess } from '@r2-webdav/shared-types';

export function jsonData<T>(data: T, init: ResponseInit = {}): Response {
	const body: ApiSuccess<T> = { ok: true, data };
	const headers = new Headers(init.headers);
	headers.set('Content-Type', 'application/json; charset=utf-8');
	headers.set('Cache-Control', 'no-store');
	return new Response(JSON.stringify(body), { ...init, headers });
}

export function jsonError(code: ApiErrorCode, message: string, status = 400): Response {
	const body: ApiFailure = { ok: false, error: { code, message } };
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
	});
}

export function errorFromStatus(status: number, fallback: string): Response {
	const errors: Record<number, [ApiErrorCode, string]> = {
		400: ['BAD_REQUEST', fallback],
		413: ['PAYLOAD_TOO_LARGE', 'Request body is too large'],
		429: ['RATE_LIMITED', 'Too many requests'],
		401: ['UNAUTHORIZED', 'Authentication required'],
		403: ['FORBIDDEN', fallback],
		404: ['NOT_FOUND', fallback],
		405: ['METHOD_NOT_ALLOWED', fallback],
		409: ['CONFLICT', fallback],
		412: ['PRECONDITION_FAILED', fallback],
		423: ['LOCKED', 'The resource is locked'],
	};
	const [code, message] = errors[status] ?? ['INTERNAL_ERROR', fallback];
	return jsonError(code, message, status >= 400 && status < 600 ? status : 500);
}

export function methodNotAllowed(methods: readonly string[]): Response {
	const response = jsonError('METHOD_NOT_ALLOWED', 'Method not allowed for this endpoint', 405);
	response.headers.set('Allow', methods.join(', '));
	return response;
}

export function escapeXml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;');
}

export function decodePathSegment(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

/** Release an unused response/R2 stream without changing the intended response on cancellation failure. */
export async function cancelBody(body: ReadableStream | null | undefined): Promise<void> {
	if (!body) return;
	try {
		await body.cancel();
	} catch {
		// The body may already be closed, locked, or rejected by a test/runtime shim.
	}
}

/** R2 returns metadata without a body when an onlyIf condition fails. */
export function failedReadIsNotModified(request: Request): boolean {
	return (
		(request.method === 'GET' || request.method === 'HEAD') &&
		!request.headers.has('If-Match') &&
		!request.headers.has('If-Unmodified-Since') &&
		(request.headers.has('If-None-Match') || request.headers.has('If-Modified-Since'))
	);
}

/** Normalize the range metadata returned by R2 for response headers. */
export function objectContentRange(object: Pick<R2ObjectBody, 'range' | 'size'>): {
	rangeOffset: number;
	rangeEnd: number;
	contentLength: number;
} {
	let rangeOffset = 0;
	let contentLength = object.size;
	if (object.range) {
		// Some R2-compatible runtimes expose all three keys with undefined values,
		// so discriminate by the value instead of key presence.
		const range = object.range as { offset?: number; length?: number; suffix?: number };
		const suffix = range.suffix;
		if (typeof suffix === 'number') {
			contentLength = Math.min(Math.max(suffix, 0), object.size);
			rangeOffset = object.size - contentLength;
		} else {
			rangeOffset = Math.min(Math.max(range.offset ?? 0, 0), object.size);
			contentLength = Math.min(Math.max(range.length ?? object.size - rangeOffset, 0), object.size - rangeOffset);
		}
	}
	return {
		rangeOffset,
		rangeEnd: rangeOffset + contentLength - 1,
		contentLength,
	};
}
