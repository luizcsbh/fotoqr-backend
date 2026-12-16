CREATE TABLE IF NOT EXISTS event_survey_criteria (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  title VARCHAR(100) NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS event_survey_criteria_event_idx ON event_survey_criteria(event_id);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_criteria_event_title_idx
  ON event_survey_criteria(event_id, lower(title));

CREATE TABLE IF NOT EXISTS event_survey_links (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  invitation_id INTEGER NOT NULL REFERENCES event_invitations(id) ON DELETE CASCADE,
  guest_id INTEGER NOT NULL REFERENCES event_guests(id) ON DELETE CASCADE,
  token_hash VARCHAR(64) NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_links_invitation_idx ON event_survey_links(invitation_id);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_links_token_idx ON event_survey_links(token_hash);
CREATE INDEX IF NOT EXISTS event_survey_links_event_idx ON event_survey_links(event_id);
CREATE INDEX IF NOT EXISTS event_survey_links_scheduled_idx ON event_survey_links(scheduled_at, sent_at);

CREATE TABLE IF NOT EXISTS event_survey_deliveries (
  id SERIAL PRIMARY KEY,
  survey_link_id INTEGER NOT NULL REFERENCES event_survey_links(id) ON DELETE CASCADE,
  channel VARCHAR(20) NOT NULL,
  destination VARCHAR(255) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_deliveries_link_channel_idx
  ON event_survey_deliveries(survey_link_id, channel);
CREATE INDEX IF NOT EXISTS event_survey_deliveries_status_idx ON event_survey_deliveries(status);

CREATE TABLE IF NOT EXISTS event_survey_responses (
  id SERIAL PRIMARY KEY,
  survey_link_id INTEGER NOT NULL REFERENCES event_survey_links(id) ON DELETE CASCADE,
  comment TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_responses_link_idx ON event_survey_responses(survey_link_id);

CREATE TABLE IF NOT EXISTS event_survey_ratings (
  id SERIAL PRIMARY KEY,
  response_id INTEGER NOT NULL REFERENCES event_survey_responses(id) ON DELETE CASCADE,
  criterion_id INTEGER NOT NULL REFERENCES event_survey_criteria(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5)
);
CREATE UNIQUE INDEX IF NOT EXISTS event_survey_ratings_response_criterion_idx
  ON event_survey_ratings(response_id, criterion_id);
CREATE INDEX IF NOT EXISTS event_survey_ratings_criterion_idx ON event_survey_ratings(criterion_id);
