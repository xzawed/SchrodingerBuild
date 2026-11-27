-- Bumped by every session revocation. Access tokens carry the value they were issued under (the
-- sep claim; tokens without it count as 0), so a revocation also ends access tokens already issued.
ALTER TABLE users ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;
