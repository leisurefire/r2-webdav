import type { FileEntry } from '@r2-webdav/shared-types';
import { describe, expect, it } from 'vitest';
import { previewResponseExceedsLimit } from '../api/client';
import { canPreview, previewLimit } from './filePreview';

function file(size: number, contentType: string): FileEntry {
	return {
		name: 'asset',
		path: 'asset',
		type: 'file',
		size,
		contentType,
		modifiedAt: new Date(0).toISOString(),
		etag: 'etag',
	};
}

describe('file preview policy', () => {
	it('uses media-specific limits instead of a single 100 KB cap', () => {
		expect(previewLimit(file(0, 'text/plain'))).toBe(2 * 1024 * 1024);
		expect(previewLimit(file(0, 'image/png'))).toBe(20 * 1024 * 1024);
		expect(previewLimit(file(0, 'application/pdf'))).toBe(50 * 1024 * 1024);
		expect(canPreview(file(10 * 1024 * 1024, 'image/png'))).toBe(true);
		expect(canPreview(file(25 * 1024 * 1024, 'image/png'))).toBe(false);
	});

	it('uses range totals and bounded response lengths to reject oversized previews', () => {
		expect(
			previewResponseExceedsLimit(
				new Headers({ 'Content-Length': '1025', 'Content-Range': 'bytes 0-1024/5000' }),
				1024,
			),
		).toBe(true);
		expect(
			previewResponseExceedsLimit(new Headers({ 'Content-Length': '512', 'Content-Range': 'bytes 0-511/512' }), 1024),
		).toBe(false);
	});
});
