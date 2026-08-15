CREATE INDEX IF NOT EXISTS r2_webdav_notes_folder_order
	ON r2_webdav_notes(user_id, folder_id, is_archived, is_pinned DESC, updated_at DESC);
