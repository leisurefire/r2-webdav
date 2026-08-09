CREATE TABLE IF NOT EXISTS r2_webdav_login_attempts (
	key_hash TEXT PRIMARY KEY,
	failures INTEGER NOT NULL,
	window_started_at TEXT NOT NULL,
	blocked_until TEXT,
	updated_at TEXT NOT NULL
);
