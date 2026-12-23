-- Phase 45: RevenueCat (iOS native in-app purchases)
--
-- Additive only — safe to run on a live database with real data. Adds one
-- nullable column to the existing `subscriptions` table so
-- revenuecat-webhook.js can write to the exact same table/columns
-- stripe-webhook.js already does (status, current_period_end,
-- cancel_at_period_end) — nothing about how the app reads subscription
-- access (hasAccess() in index.html, hasPaidAccess() in _shared.js) changes
-- at all, since both already just read `status`.
--
-- revenuecat_app_user_id is RevenueCat's own identifier for the subscriber
-- (this app sets it to the Supabase user's own uuid via Purchases.logIn(),
-- so it's always equal to subscriptions.user_id in practice) — stored
-- separately anyway, matching the existing stripe_customer_id/
-- stripe_subscription_id columns, so support/debugging has an explicit
-- record of which provider last wrote a given row, the same way those two
-- columns already make Stripe's identifiers visible.

alter table subscriptions
  add column if not exists revenuecat_app_user_id text;
