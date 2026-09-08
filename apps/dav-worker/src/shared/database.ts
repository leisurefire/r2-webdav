import type { Env } from '../env';

const SESSION_TABLE = 'r2_webdav_sessions';
const LOGIN_ATTEMPT_TABLE = 'r2_webdav_login_attempts';
const MAX_NOTE_FOLDER_DEPTH = 100;
const databaseInitializations = new WeakMap<D1Database, Promise<void>>();

export class DatabaseSetupError extends Error {}

export async function ensureDatabase(env: Env): Promise<void> {
	if (!env.NOTES_DB) throw new DatabaseSetupError('D1 binding NOTES_DB is missing');
	const existing = databaseInitializations.get(env.NOTES_DB);
	if (existing) return existing;
	const initialization = initializeDatabase(env).catch((error) => {
		databaseInitializations.delete(env.NOTES_DB);
		throw error;
	});
	databaseInitializations.set(env.NOTES_DB, initialization);
	return initialization;
}

async function initializeDatabase(env: Env): Promise<void> {
	try {
		await env.NOTES_DB.batch([
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS ${SESSION_TABLE} (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				device_name TEXT NOT NULL,
				browser TEXT NOT NULL,
				platform TEXT NOT NULL,
				device_type TEXT NOT NULL,
				ip TEXT,
				user_agent TEXT,
				created_at TEXT NOT NULL,
				last_seen_at TEXT NOT NULL,
				expires_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(
				`CREATE INDEX IF NOT EXISTS r2_webdav_sessions_user_expiry ON ${SESSION_TABLE}(user_id, expires_at)`,
			),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS ${LOGIN_ATTEMPT_TABLE} (
				key_hash TEXT PRIMARY KEY,
				failures INTEGER NOT NULL,
				window_started_at TEXT NOT NULL,
				blocked_until TEXT,
				updated_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(
				`CREATE INDEX IF NOT EXISTS r2_webdav_login_attempts_updated ON ${LOGIN_ATTEMPT_TABLE}(updated_at)`,
			),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_ai_rate_limits (
				key_hash TEXT PRIMARY KEY,
				window_started_at INTEGER NOT NULL,
				requests INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_ai_rate_limits_updated ON r2_webdav_ai_rate_limits(updated_at)',
			),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_notes (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				title TEXT NOT NULL,
				content TEXT NOT NULL DEFAULT '',
				is_pinned INTEGER NOT NULL DEFAULT 0,
				is_archived INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				accessed_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(`CREATE TABLE IF NOT EXISTS r2_webdav_note_folders (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				name TEXT NOT NULL COLLATE NOCASE,
				parent_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_user_order ON r2_webdav_notes(user_id, is_archived, is_pinned DESC, updated_at DESC)',
			),
		]);
		const noteColumns = await env.NOTES_DB.prepare('PRAGMA table_info(r2_webdav_notes)').all<{ name: string }>();
		if (!noteColumns.results.some((column) => column.name === 'folder_id')) {
			await env.NOTES_DB.prepare(
				'ALTER TABLE r2_webdav_notes ADD COLUMN folder_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL',
			).run();
		}
		if (!noteColumns.results.some((column) => column.name === 'ai_chats')) {
			await env.NOTES_DB.prepare("ALTER TABLE r2_webdav_notes ADD COLUMN ai_chats TEXT NOT NULL DEFAULT '[]'").run();
		}
		const folderColumns = await env.NOTES_DB.prepare('PRAGMA table_info(r2_webdav_note_folders)').all<{
			name: string;
		}>();
		if (!folderColumns.results.some((column) => column.name === 'parent_id')) {
			await env.NOTES_DB.prepare(
				'ALTER TABLE r2_webdav_note_folders ADD COLUMN parent_id TEXT REFERENCES r2_webdav_note_folders(id) ON DELETE SET NULL',
			).run();
		}
		// Indexes and integrity triggers share one transactional D1 round trip.
		await env.NOTES_DB.batch([
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder ON r2_webdav_notes(user_id, folder_id, is_archived, updated_at DESC)',
			),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC)',
			),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_user_order_stable ON r2_webdav_notes(user_id, is_archived, is_pinned DESC, updated_at DESC, id DESC)',
			),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order_stable ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC, id DESC)',
			),
			env.NOTES_DB.prepare(
				'CREATE INDEX IF NOT EXISTS r2_webdav_note_folders_parent ON r2_webdav_note_folders(user_id, parent_id, name COLLATE NOCASE)',
			),
			env.NOTES_DB.prepare(
				"CREATE UNIQUE INDEX IF NOT EXISTS r2_webdav_note_folders_sibling_name ON r2_webdav_note_folders(user_id, COALESCE(parent_id, ''), name COLLATE NOCASE)",
			),
			env.NOTES_DB.prepare(`CREATE TRIGGER IF NOT EXISTS r2_webdav_folder_parent_insert
				BEFORE INSERT ON r2_webdav_note_folders BEGIN
					SELECT RAISE(ABORT, 'invalid folder parent') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
						SELECT 1 FROM r2_webdav_note_folders WHERE id = NEW.parent_id AND user_id = NEW.user_id
					);
					SELECT RAISE(ABORT, 'folder depth limit') WHERE (
						WITH RECURSIVE ancestors(id, parent_id, depth) AS (
							SELECT id, parent_id, 1 FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION ALL
							SELECT folder.id, folder.parent_id, ancestors.depth + 1
							FROM r2_webdav_note_folders folder JOIN ancestors ON folder.id = ancestors.parent_id
							WHERE folder.user_id = NEW.user_id AND ancestors.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						)
						SELECT COALESCE(MAX(depth), 0) + 1 FROM ancestors
					) > ${MAX_NOTE_FOLDER_DEPTH};
				END`),
			env.NOTES_DB.prepare(`CREATE TRIGGER IF NOT EXISTS r2_webdav_folder_parent_update
				BEFORE UPDATE OF parent_id, user_id ON r2_webdav_note_folders BEGIN
					SELECT RAISE(ABORT, 'invalid folder parent') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
						SELECT 1 FROM r2_webdav_note_folders WHERE id = NEW.parent_id AND user_id = NEW.user_id
					);
					SELECT RAISE(ABORT, 'folder cycle') WHERE NEW.parent_id IS NOT NULL AND EXISTS (
						WITH RECURSIVE ancestors(id, parent_id) AS (
							SELECT id, parent_id FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION
							SELECT folder.id, folder.parent_id FROM r2_webdav_note_folders folder
							JOIN ancestors ON folder.id = ancestors.parent_id WHERE folder.user_id = NEW.user_id
						)
						SELECT 1 FROM ancestors WHERE id = NEW.id
					);
					SELECT RAISE(ABORT, 'folder depth limit') WHERE (
						WITH RECURSIVE
						ancestors(id, parent_id, depth) AS (
							SELECT id, parent_id, 1 FROM r2_webdav_note_folders
							WHERE id = NEW.parent_id AND user_id = NEW.user_id
							UNION ALL
							SELECT folder.id, folder.parent_id, ancestors.depth + 1
							FROM r2_webdav_note_folders folder JOIN ancestors ON folder.id = ancestors.parent_id
							WHERE folder.user_id = NEW.user_id AND ancestors.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						),
						descendants(id, depth) AS (
							SELECT NEW.id, 1
							UNION ALL
							SELECT folder.id, descendants.depth + 1
							FROM r2_webdav_note_folders folder JOIN descendants ON folder.parent_id = descendants.id
							WHERE folder.user_id = NEW.user_id AND descendants.depth <= ${MAX_NOTE_FOLDER_DEPTH}
						)
						SELECT COALESCE((SELECT MAX(depth) FROM ancestors), 0) +
						       COALESCE((SELECT MAX(depth) FROM descendants), 1)
					) > ${MAX_NOTE_FOLDER_DEPTH};
				END`),
		]);
	} catch (error) {
		throw new DatabaseSetupError(error instanceof Error ? error.message : 'D1 schema initialization failed');
	}
}
