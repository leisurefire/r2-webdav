CREATE TABLE IF NOT EXISTS r2_webdav_mcp_tokens (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	scopes TEXT NOT NULL,
	file_prefix TEXT,
	calendar_ids TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	last_used_at INTEGER,
	rate_window INTEGER NOT NULL DEFAULT 0,
	requests INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS r2_webdav_mcp_tokens_user ON r2_webdav_mcp_tokens(user_id, expires_at);
