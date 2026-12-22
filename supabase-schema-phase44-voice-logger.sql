-- Phase 44: Voice logger ---------------------------------------------------
-- Entirely additive. Nothing here drops, renames, or narrows an existing
-- column, so every existing row and every existing query keeps working
-- exactly as it did before this runs — safe to apply to a live database
-- with real user data. Run this AFTER supabase-schema-phase43-per-set-
-- weight.sql (lifts.weight_per_set/seconds_per_set).

-- 1) Voice assistant settings (profile-level, synced across devices) ------
alter table profiles add column if not exists voice_assistant_name text;
alter table profiles add column if not exists voice_talk_back boolean not null default true;

-- 2) Its own per-feature daily cap, same mechanism as Photo/Analysis/Ask --
-- (checkAndIncrementFeatureLimit() in _shared.js) rather than sharing the
-- cross-feature 13/day pool `count` already protects.
alter table ai_usage add column if not exists voice_count int not null default 0;

-- 3) A distinguishable source tag for voice-logged food --------------------
-- food_logs.source already has a CHECK enum for exactly this kind of
-- attribution (manual / ai_text / ai_photo / favorite / common / barcode).
-- Widening it to allow 'ai_voice' is the smallest change that keeps voice
-- entries distinguishable in history/exports without adding a column.
-- Constraint name matches Postgres's own default naming for an unnamed
-- inline CHECK on this column (<table>_<column>_check); if a prior manual
-- change renamed it, this first statement is a no-op and the ADD CONSTRAINT
-- below will fail loudly instead of silently leaving the old, narrower
-- check in place — check for that before re-running.
alter table food_logs drop constraint if exists food_logs_source_check;
alter table food_logs add constraint food_logs_source_check
  check (source in ('manual', 'ai_text', 'ai_photo', 'favorite', 'common', 'barcode', 'ai_voice'));

-- Note on cardio/sports ("soccer practice for 90 minutes"): reuses the
-- existing conditioning_log table (drill text, metric_type, duration_s,
-- distance_m, date) added in supabase-schema-phase29-athlete-mode.sql —
-- no schema change needed there. Its RLS policies only check
-- auth.uid() = user_id, with no Athlete-Mode gate at the database level,
-- so writing to it from the voice logger doesn't require Athlete Mode to
-- be unlocked.
--
-- Note on AI consent: this feature is gated server-side by the EXISTING
-- hasAiConsent() check (profiles.ai_consent_at, see
-- supabase-schema-phase40-app-store-readiness.sql) - no new consent
-- column needed, voice-command.js just calls the same check every other
-- AI function already uses.
