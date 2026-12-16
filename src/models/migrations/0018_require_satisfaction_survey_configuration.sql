ALTER TABLE events
  ADD COLUMN IF NOT EXISTS satisfaction_survey_configured BOOLEAN NOT NULL DEFAULT false;
