ALTER TABLE event_invitations ADD COLUMN IF NOT EXISTS entry_code VARCHAR(8);
CREATE UNIQUE INDEX IF NOT EXISTS event_invitations_entry_code_idx ON event_invitations(entry_code);
