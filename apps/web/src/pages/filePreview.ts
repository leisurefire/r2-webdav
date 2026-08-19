import type { FileEntry } from '@r2-webdav/shared-types';

export function fileExtension(path: string): string {
	return path.split('/').at(-1)?.split('.').at(-1)?.toLowerCase() ?? '';
}

export function previewContentType(entry: FileEntry): string {
	if (entry.contentType) return entry.contentType;
	const ext = fileExtension(entry.path);
	return (
		(
			{
				txt: 'text/plain',
				json: 'application/json',
				md: 'text/markdown',
				png: 'image/png',
				jpg: 'image/jpeg',
				jpeg: 'image/jpeg',
				gif: 'image/gif',
				webp: 'image/webp',
				svg: 'image/svg+xml',
				mp3: 'audio/mpeg',
				wav: 'audio/wav',
				ogg: 'audio/ogg',
				mp4: 'video/mp4',
				webm: 'video/webm',
				pdf: 'application/pdf',
			} as Record<string, string>
		)[ext] ?? 'application/octet-stream'
	);
}

export function previewLimit(entry: FileEntry): number {
	const type = previewContentType(entry);
	if (type.startsWith('text/') || type === 'application/json') return 2 * 1024 * 1024;
	if (type.startsWith('image/')) return 20 * 1024 * 1024;
	if (type.startsWith('audio/') || type.startsWith('video/') || type === 'application/pdf') return 50 * 1024 * 1024;
	return 1024 * 1024;
}

export function canPreview(entry: FileEntry): boolean {
	return entry.type === 'file' && entry.size <= previewLimit(entry);
}
