-- Google sign-in. Applied by the server at startup (ensureSchema)
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_email VARCHAR(255);

CREATE UNIQUE INDEX IF NOT EXISTS users_google_id_unique_idx ON users (google_id);
-- One account per e-mail among those that can log in, with a password or with Google
CREATE UNIQUE INDEX IF NOT EXISTS users_login_email_unique_idx
  ON users (lower(email))
  WHERE password_hash IS NOT NULL OR google_id IS NOT NULL;
