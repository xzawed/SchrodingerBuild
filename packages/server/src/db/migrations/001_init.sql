CREATE TABLE users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL,
  totp_secret_enc bytea NOT NULL, totp_last_step bigint NOT NULL DEFAULT 0,
  role text NOT NULL CHECK (role IN ('admin','developer')),
  disabled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE projects (
  id uuid PRIMARY KEY, name text NOT NULL UNIQUE,
  rekey_required boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (project_id, user_id));
CREATE TABLE master_keys (
  id uuid PRIMARY KEY, root_key_id text NOT NULL, wrapped bytea,      -- 폐기 시 wrapped = NULL
  created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz);
CREATE UNIQUE INDEX master_keys_one_current ON master_keys ((retired_at IS NULL)) WHERE retired_at IS NULL;
CREATE TABLE data_keys (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version integer NOT NULL,
  master_key_id uuid REFERENCES master_keys(id), wrapped bytea,       -- destroyed 시 NULL
  status text NOT NULL CHECK (status IN ('active','readonly','destroyed')),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (project_id, version));
CREATE UNIQUE INDEX data_keys_one_active ON data_keys (project_id) WHERE status = 'active';
CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL, token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL, used_at timestamptz, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX refresh_tokens_user_id ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_family_id ON refresh_tokens (family_id);
CREATE TABLE build_tokens (
  id uuid PRIMARY KEY, token_hash bytea NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
  user_id uuid, project_id uuid, action text NOT NULL, result text NOT NULL CHECK (result IN ('ok','denied','error')),
  ip text, client text, detail jsonb NOT NULL DEFAULT '{}');
CREATE INDEX audit_log_at ON audit_log (at DESC);
