-- AI-chosen delivery for a review draft: reply or forward, plus To / Cc
-- picked from the people on the lead's latest email.
ALTER TABLE interested_autoresponder_drafts ADD COLUMN IF NOT EXISTS delivery JSONB;
