ALTER TABLE projects
  ADD COLUMN rekey_lease_session uuid REFERENCES edit_sessions(id) ON DELETE SET NULL,
  ADD COLUMN rekey_lease_expires_at timestamptz;
