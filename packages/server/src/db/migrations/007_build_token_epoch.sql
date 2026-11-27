-- The users.session_epoch a build token was issued under. A session revocation bumps the user's
-- epoch, so a token issued before it is refused at redemption. Existing tokens count as 0.
ALTER TABLE build_tokens ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;
