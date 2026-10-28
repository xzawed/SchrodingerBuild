CREATE TABLE project_name_keys (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  master_key_id uuid NOT NULL REFERENCES master_keys(id),
  wrapped bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
