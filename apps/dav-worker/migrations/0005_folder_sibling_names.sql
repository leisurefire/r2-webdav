PRAGMA legacy_alter_table = OFF;
PRAGMA defer_foreign_keys = ON;

CREATE TABLE r2_webdav_note_folder_links (
	note_id TEXT PRIMARY KEY,
	folder_id TEXT
);

INSERT INTO r2_webdav_note_folder_links (note_id, folder_id)
	SELECT id, folder_id FROM r2_webdav_notes WHERE folder_id IS NOT NULL;

CREATE TABLE r2_webdav_note_folders_new (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	name TEXT NOT NULL COLLATE NOCASE,
	parent_id TEXT REFERENCES r2_webdav_note_folders_new(id) ON DELETE SET NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

INSERT INTO r2_webdav_note_folders_new (id, user_id, name, parent_id, created_at, updated_at)
	SELECT id, user_id, name, parent_id, created_at, updated_at FROM r2_webdav_note_folders;

DROP TABLE r2_webdav_note_folders;
ALTER TABLE r2_webdav_note_folders_new RENAME TO r2_webdav_note_folders;

UPDATE r2_webdav_notes
	SET folder_id = (SELECT folder_id FROM r2_webdav_note_folder_links WHERE note_id = r2_webdav_notes.id)
	WHERE id IN (SELECT note_id FROM r2_webdav_note_folder_links);

DROP TABLE r2_webdav_note_folder_links;

CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder
	ON r2_webdav_notes(user_id, folder_id, is_archived, updated_at DESC);

CREATE INDEX IF NOT EXISTS r2_webdav_note_folders_parent
	ON r2_webdav_note_folders(user_id, parent_id, name COLLATE NOCASE);

CREATE UNIQUE INDEX IF NOT EXISTS r2_webdav_note_folders_sibling_name
	ON r2_webdav_note_folders(user_id, COALESCE(parent_id, ''), name COLLATE NOCASE);
