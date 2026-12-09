-- 011 (2.9): seconds of audio transcribed per user per day (counts only; recordings and transcripts are never stored).
-- Transcription rows use provider 'transcription:<service>' and zero tokens.
ALTER TABLE usage_daily ADD COLUMN audio_ms bigint NOT NULL DEFAULT 0;
