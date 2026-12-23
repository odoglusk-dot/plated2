# App Store Connect — App Privacy questionnaire (draft)

Drafted from the actual schema (`reset-schema.sql`) and server code
(`netlify/functions/*.js`), not guessed. Paste these answers into App Store
Connect → your app → App Privacy → "Get Started" / "Edit". Apple's
questionnaire is a long series of yes/no + category screens; this groups
the answers by their data-type categories so you can go through it in one
pass. Re-check this if a new table/column or a new third-party integration
is added later — it goes stale otherwise.

## Does this app collect data?

**Yes.**

## Data types to declare, with "linked to your identity" = Yes for all of them

(Every table has a `user_id` foreign key tied to the signed-in account, so
nothing here qualifies as "not linked to you.")

### Contact Info
- **Email Address** — collected at signup (Supabase Auth), used for App
  Functionality (login) and Other Purposes (password reset,
  reminder/trial-ending emails via Resend — `send-reminder-emails.js`,
  `stripe-webhook.js`'s trial reminder). Not used for tracking.
- **Name** — `profiles.display_name`, used for App Functionality only.

### Health & Fitness
- **Fitness** — `lifts`, `conditioning_log`, `workout_sessions`,
  `training_splits`, `plans`, `exercise_goals` (workouts, exercises, sets/
  reps/weight, cardio). App Functionality only.
- **Other Health Data** — `food_logs`, `water_logs`, `weight_log`,
  `body_stats`, `sleep_log`, `steps_log`, `supplement_logs` (nutrition,
  body weight, sleep, step count, supplements). App Functionality only.
  Confirmed live: `body_stats`/`sleep_log`/`steps_log` can also be
  populated via Apple Health — not through HealthKit inside this app
  directly, but through an iOS Shortcut the user builds once (Profile →
  Apple Health Sync), which reads their own Health data and posts it to
  this app's own webhook. Same data categories either way, so no separate
  declaration needed — just worth knowing the actual data path if Apple
  asks about it during review.

### User Content
- **Photos or Videos** — `photos` table (meal photos uploaded for AI macro
  estimation, stored via Supabase Storage at `storage_path`). App
  Functionality only. These are also sent to Anthropic (Claude) for the AI
  estimate itself — see the Third Parties section below.
- **Other User Content** — `athlete_journal_entries`,
  `athlete_confidence_entries`, food-log notes, photo notes — free-text the
  user writes. App Functionality only.

### Identifiers
- **User ID** — Supabase `auth.users.id` (uuid), RevenueCat's
  `app_user_id` (same uuid), Stripe's `customer`/`subscription` ids. App
  Functionality only.

### Purchases
- **Purchase History** — `subscriptions`, `external_purchase_log`,
  `trial_used`. App Functionality only.

### Usage Data
- **Product Interaction** — streaks, achievements
  (`user_achievements`), group/friend features
  (`friendships`/`groups`/`group_members`), onboarding step. App
  Functionality + Analytics (if you look at this yourselves to improve the
  app — answer based on whether you actually do).

### Diagnostics
- **Crash Data / Performance Data** — only if `SENTRY_DSN` is actually set
  in your Netlify environment (the code no-ops silently if it isn't — check
  whether you've configured this). If it is: declare Crash Data, purpose
  App Functionality, and name Sentry as the service in your privacy policy
  if it isn't already there.

### Not collected (confirm before submitting)
- Precise/Coarse Location — not in the schema, not referenced in any
  function. Leave unchecked.
- Contacts — not collected. Leave unchecked.
- Browsing/Search History — not collected. Leave unchecked.
- Financial Info beyond purchase history (e.g. raw card numbers) — never
  touches your server; Stripe/Apple handle card data directly. Leave
  unchecked.

## "Data Used to Track You"

**Answer No to all tracking questions.** This app has no advertising SDK,
no IDFA usage, no cross-app/cross-site tracking of any kind (confirmed:
no `NSUserTrackingUsageDescription`, no ad SDKs in the codebase) — so no
App Tracking Transparency prompt is needed either.

## Third parties data is actually shared with (for your privacy policy text, not a direct App Store Connect field)

| Service | What it receives | Why |
|---|---|---|
| Supabase | Everything (it's your database/auth/storage) | Core infrastructure |
| Anthropic (Claude) | Food photos/text descriptions, workout history for AI analysis, Ask-AI questions | AI macro estimation, post-workout analysis, Ask AI |
| Stripe | Email, payment info (handled by Stripe directly, not your server) | Web billing |
| RevenueCat / Apple | App Store transaction data, the Supabase user id (as `app_user_id`) | iOS billing |
| Resend | Email address | Transactional emails (trial ending, daily reminders) |
| Sentry (if configured) | Error messages/stack traces | Crash/error diagnostics |

Cross-check this table against your existing `privacy.html` — if any of
these aren't named there yet, that page needs updating too (not done as
part of this draft, since legal-text edits need your explicit sign-off,
not a code audit's own judgment call).
