CREATE TABLE host_accounts (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE oauth_tokens (
  host_id TEXT NOT NULL REFERENCES host_accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider = 'gdrive'),
  encrypted_refresh_token TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  scope TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(host_id,provider)
);
CREATE TABLE abuse_reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  reporter_ip_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX abuse_session ON abuse_reports(session_id,created_at);
