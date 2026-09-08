import { isRecord } from '@r2-webdav/shared-types';

export function extractSseFrames(buffer: string, flush = false): { frames: string[]; remainder: string } {
	const frames: string[] = [];
	const separator = /\r\n\r\n|\n\n|\r\r/g;
	let start = 0;
	for (let match = separator.exec(buffer); match; match = separator.exec(buffer)) {
		frames.push(buffer.slice(start, match.index));
		start = match.index + match[0].length;
	}
	let remainder = buffer.slice(start);
	if (flush && remainder.trim()) {
		frames.push(remainder);
		remainder = '';
	}
	return { frames, remainder };
}

export function sseFrameData(frame: string): string | null {
	const data: string[] = [];
	for (const line of frame.split(/\r\n|\r|\n/)) {
		if (line === 'data') data.push('');
		else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
	}
	return data.length ? data.join('\n') : null;
}

export type AiSseFrame = { kind: 'done' } | { kind: 'ignored' } | { kind: 'token'; token: string };

/** Provider payloads are untrusted; only a nonempty text delta reaches consumers. */
export function parseAiSseFrame(frame: string): AiSseFrame {
	const value = sseFrameData(frame)?.trim();
	if (value === '[DONE]') return { kind: 'done' };
	if (!value) return { kind: 'ignored' };
	let payload: unknown;
	try {
		payload = JSON.parse(value);
	} catch {
		return { kind: 'ignored' };
	}
	const choice: unknown = isRecord(payload) && Array.isArray(payload.choices) ? payload.choices[0] : null;
	const token = isRecord(choice) && isRecord(choice.delta) ? choice.delta.content : null;
	return typeof token === 'string' && token ? { kind: 'token', token } : { kind: 'ignored' };
}
