-- Tracks whether an answered "To review" item has already been acted on,
-- so scripts/review-answers.mjs lists only newly answered items by default.
-- Cleared whenever the owner changes an answer in the admin panel.
ALTER TABLE review_items ADD COLUMN applied_at TEXT NOT NULL DEFAULT '';
