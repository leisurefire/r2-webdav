import { FILE_STORAGE_ROOT } from '@r2-webdav/shared-types';

export interface Env {
	bucket: R2Bucket;
	NOTES_DB: D1Database;
	USERNAME: string;
	PASSWORD: string;
	CORS_ORIGIN?: string;
	MCP_ENABLED?: string;
}

export const DEFAULT_USER = 'default';
export const FILE_ROOT = FILE_STORAGE_ROOT;
export const CALDAV_ROOT = `caldav/${DEFAULT_USER}`;
