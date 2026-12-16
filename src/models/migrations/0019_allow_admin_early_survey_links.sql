ALTER TABLE event_survey_links
  ADD COLUMN IF NOT EXISTS eligibility_override BOOLEAN NOT NULL DEFAULT false;
