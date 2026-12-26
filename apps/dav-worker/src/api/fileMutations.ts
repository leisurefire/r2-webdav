import type { Env } from '../env';
import { handleWebDav } from '../webdav';
import { errorFromStatus, jsonData } from '../shared/http';

// REST is an adapter over the DAV mutation authority, including locks, leases and CAS.
export function pathUrl(path: string): string {
	return `https://dav.internal/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export async function davMutation(
	request: Request,
	env: Env,
	method: string,
	path: string,
	headers?: HeadersInit,
): Promise<Response> {
	const davHeaders = new Headers(headers);
	for (const name of [
		'If-Match',
		'If-None-Match',
		'If-Unmodified-Since',
		'If',
		'Lock-Token',
		'Content-Type',
		'Content-Length',
	]) {
		if (name === 'Content-Length' && method !== 'PUT') continue;
		const value = request.headers.get(name);
		if (value !== null && !davHeaders.has(name)) davHeaders.set(name, value);
	}
	const response = await handleWebDav(
		new Request(pathUrl(path), {
			method,
			headers: davHeaders,
			body: method === 'PUT' ? request.body : undefined,
		}),
		env.bucket,
		env.NOTES_DB,
	);
	if (!response.ok) {
		const error = errorFromStatus(response.status, (await response.text()) || 'File operation failed');
		for (const name of ['Allow', 'Retry-After']) {
			const value = response.headers.get(name);
			if (value !== null) error.headers.set(name, value);
		}
		return error;
	}
	return jsonData(
		{
			status: response.status,
			etag: response.headers.get('ETag') ?? undefined,
			modifiedAt: response.headers.get('Last-Modified') ?? undefined,
		},
		{ status: response.status === 204 ? 200 : response.status },
	);
}
