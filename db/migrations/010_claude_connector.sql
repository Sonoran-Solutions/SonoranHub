-- OAuth clients and tokens for the Claude custom connector (MCP endpoint at /mcp).
-- Authorization codes are short-lived and kept in memory; only clients and tokens persist.

CREATE TABLE connector_oauth_clients (
  client_id text PRIMARY KEY,
  client_name text,
  redirect_uris jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE connector_oauth_tokens (
  id uuid PRIMARY KEY,
  grant_id uuid NOT NULL,
  client_id text NOT NULL REFERENCES connector_oauth_clients(client_id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES owner_accounts(id) ON DELETE CASCADE,
  access_token_hash text NOT NULL UNIQUE,
  refresh_token_hash text NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

CREATE INDEX connector_oauth_tokens_grant_idx ON connector_oauth_tokens (grant_id);
CREATE INDEX connector_oauth_tokens_active_idx
  ON connector_oauth_tokens (refresh_expires_at DESC)
  WHERE revoked_at IS NULL;
