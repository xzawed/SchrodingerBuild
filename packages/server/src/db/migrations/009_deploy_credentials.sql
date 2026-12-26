-- Long-lived run-only credentials of a project (M14). Only the SHA-256 of the secret is kept.
-- created_by has no ON DELETE: a user row cannot go while a credential it made is still listed.
CREATE TABLE deploy_credentials (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (label ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  secret_hash bytea NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IN ('admin', 'creator_disabled')),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)));
CREATE INDEX deploy_credentials_project ON deploy_credentials (project_id);
CREATE INDEX deploy_credentials_created_by ON deploy_credentials (created_by);
