ALTER TABLE event_survey_ratings
  ADD COLUMN IF NOT EXISTS comment TEXT;
