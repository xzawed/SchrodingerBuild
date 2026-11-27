-- What a build token unlocks: 'build' redeems to the data keys and the name key, 'run' only to the
-- artifact keys derived from the data keys (M3-A). Tokens issued before this migration are build tokens.
ALTER TABLE build_tokens ADD COLUMN purpose text NOT NULL DEFAULT 'build' CHECK (purpose IN ('build', 'run'));
