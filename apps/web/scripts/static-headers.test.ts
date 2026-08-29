import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const headersPath = fileURLToPath(new URL('../public/_headers', import.meta.url));

describe('static deployment headers', () => {
	it('keeps the browser security baseline enabled', async () => {
		const headers = await readFile(headersPath, 'utf8');

		expect(headers).toContain("Content-Security-Policy: default-src 'self'");
		expect(headers).toContain("frame-ancestors 'none'");
		expect(headers).toContain("object-src 'none'");
		expect(headers).toContain('Strict-Transport-Security: max-age=31536000');
		expect(headers).toContain('Cross-Origin-Opener-Policy: same-origin');
		expect(headers).toContain('Cross-Origin-Resource-Policy: same-origin');
		expect(headers).toContain('Referrer-Policy: no-referrer');
		expect(headers).toContain('X-Content-Type-Options: nosniff');
		expect(headers).toContain('X-Frame-Options: DENY');
	});
});
