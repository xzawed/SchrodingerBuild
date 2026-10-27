ALTER TABLE users
  ALTER COLUMN password_hash DROP NOT NULL,
  ALTER COLUMN totp_secret_enc DROP NOT NULL,
  ADD COLUMN failed_password_count integer NOT NULL DEFAULT 0,
  ADD COLUMN failed_totp_count integer NOT NULL DEFAULT 0,
  ADD COLUMN locked_at timestamptz,
  ADD COLUMN unlock_until timestamptz,
  ADD COLUMN last_unlock_mail_at timestamptz;
CREATE TABLE account_links (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('invite','totp_reset','password_reset','unlock')),
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  invalidated_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  step_token_hash bytea,
  step_expires_at timestamptz,
  pending_totp_secret_enc bytea,
  email_code_hash bytea,
  email_code_expires_at timestamptz,
  email_code_sent_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX account_links_user_purpose ON account_links (user_id, purpose);
