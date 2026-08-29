CREATE INDEX IF NOT EXISTS r2_webdav_login_attempts_updated
ON r2_webdav_login_attempts(updated_at);

CREATE INDEX IF NOT EXISTS r2_webdav_notes_user_order_stable
ON r2_webdav_notes(user_id, is_archived, is_pinned DESC, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order_stable
ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS r2_webdav_metadata_leases (
	resource_key TEXT PRIMARY KEY,
	lease_token TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS r2_webdav_ai_rate_limits (
	key_hash TEXT PRIMARY KEY,
	window_started_at INTEGER NOT NULL,
	requests INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS r2_webdav_ai_rate_limits_updated
ON r2_webdav_ai_rate_limits(updated_at);

DROP TRIGGER IF EXISTS r2_webdav_folder_parent_insert;
DROP TRIGGER IF EXISTS r2_webdav_folder_parent_update;

CREATE TRIGGER r2_webdav_folder_parent_insert
BEFORE INSERT ON r2_webdav_note_folders
BEGIN
	SELECT RAISE(ABORT, 'invalid folder parent')
	WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM r2_webdav_note_folders
		WHERE id = NEW.parent_id AND user_id = NEW.user_id
	);
	SELECT RAISE(ABORT, 'folder depth limit')
	WHERE (
		WITH RECURSIVE ancestors(id, parent_id, depth) AS (
			SELECT id, parent_id, 1 FROM r2_webdav_note_folders
			WHERE id = NEW.parent_id AND user_id = NEW.user_id
			UNION ALL
			SELECT folder.id, folder.parent_id, ancestors.depth + 1
			FROM r2_webdav_note_folders folder
			JOIN ancestors ON folder.id = ancestors.parent_id
			WHERE folder.user_id = NEW.user_id AND ancestors.depth <= 100
		)
		SELECT COALESCE(MAX(depth), 0) + 1 FROM ancestors
	) > 100;
END;

CREATE TRIGGER r2_webdav_folder_parent_update
BEFORE UPDATE OF parent_id, user_id ON r2_webdav_note_folders
BEGIN
	SELECT RAISE(ABORT, 'invalid folder parent')
	WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM r2_webdav_note_folders
		WHERE id = NEW.parent_id AND user_id = NEW.user_id
	);
	SELECT RAISE(ABORT, 'folder cycle')
	WHERE NEW.parent_id IS NOT NULL AND EXISTS (
		WITH RECURSIVE ancestors(id, parent_id) AS (
			SELECT id, parent_id FROM r2_webdav_note_folders
			WHERE id = NEW.parent_id AND user_id = NEW.user_id
			UNION
			SELECT folder.id, folder.parent_id
			FROM r2_webdav_note_folders folder
			JOIN ancestors ON folder.id = ancestors.parent_id
			WHERE folder.user_id = NEW.user_id
		)
		SELECT 1 FROM ancestors WHERE id = NEW.id
	);
	SELECT RAISE(ABORT, 'folder depth limit')
	WHERE (
		WITH RECURSIVE
		ancestors(id, parent_id, depth) AS (
			SELECT id, parent_id, 1 FROM r2_webdav_note_folders
			WHERE id = NEW.parent_id AND user_id = NEW.user_id
			UNION ALL
			SELECT folder.id, folder.parent_id, ancestors.depth + 1
			FROM r2_webdav_note_folders folder
			JOIN ancestors ON folder.id = ancestors.parent_id
			WHERE folder.user_id = NEW.user_id AND ancestors.depth <= 100
		),
		descendants(id, depth) AS (
			SELECT NEW.id, 1
			UNION ALL
			SELECT folder.id, descendants.depth + 1
			FROM r2_webdav_note_folders folder
			JOIN descendants ON folder.parent_id = descendants.id
			WHERE folder.user_id = NEW.user_id AND descendants.depth <= 100
		)
		SELECT COALESCE((SELECT MAX(depth) FROM ancestors), 0) +
		       COALESCE((SELECT MAX(depth) FROM descendants), 1)
	) > 100;
END;
