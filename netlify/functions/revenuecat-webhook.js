// POST — called by RevenueCat, not the app. Configure this URL as a webhook
// in the RevenueCat dashboard (Project settings -> Integrations -> Webhooks),
// with its "Authorization header value" set to the same string as
// REVENUECAT_WEBHOOK_SECRET below (RevenueCat's auth model is a plain
// shared-secret header, not an HMAC signature like Stripe's).
//
// This is the iOS counterpart to stripe-webhook.js — same subscriptions
// table, same status values, same reasoning throughout (see that file's own
// comments for the parts that are identical). index.html's hasAccess() and
// _shared.js's hasPaidAccess() don't know or care which of the two wrote a
// given row; both already just read `status`.
//
// Writes to `subscriptions` using the service-role key — same as
// stripe-webhook.js, the only place in the app allowed to write to that
// table (RLS gives every user select-own but no insert/update policy).
const { jsonResponse, captureError, withErrorReporting } = require('./_shared');

// RevenueCat's own event types for an auto-renewing subscription. Anything
// not in this set (NON_RENEWING_PURCHASE, SUBSCRIPTION_EXTENDED,
// INVOICE_ISSUANCE, TRANSFER, TEST, ...) is acknowledged without touching
// the subscriptions table — either because it doesn't map to our status
// enum cleanly, or because there's nothing useful to persist for it yet.
const RENEWAL_EVENTS = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'UNCANCELLATION', 'PRODUCT_CHANGE']);

function verifyRevenueCatAuth(authHeader, secret) {
  if (!authHeader || !secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const actual = Buffer.from(authHeader, 'utf8');
  if (expected.length !== actual.length) return false;
  const crypto = require('crypto');
  return crypto.timingSafeEqual(expected, actual);
}

exports.handler = withErrorReporting(async (event) => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  if (!process.env.REVENUECAT_WEBHOOK_SECRET || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return jsonResponse(500, { error: 'Server is not configured for RevenueCat webhooks.' });
  }

  const authHeader = event.headers.authorization || event.headers.Authorization;
  if (!verifyRevenueCatAuth(authHeader, process.env.REVENUECAT_WEBHOOK_SECRET)) {
    return jsonResponse(401, { error: 'Invalid authorization.' });
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return jsonResponse(400, { error: 'Invalid payload.' });
  }

  const rcEvent = payload.event || {};
  // RevenueCat's own "Send Test Event" button in the dashboard sends a
  // minimal payload with no real app_user_id — ack it so that button
  // doesn't just show a failure, without touching anything.
  if (rcEvent.type === 'TEST') {
    return jsonResponse(200, { received: true });
  }

  // app_user_id is whatever index.html's revenueCatLogIn() passed to
  // Purchases.logIn() - this app always sets that to the Supabase user's
  // own uuid, so it's directly usable as subscriptions.user_id with no
  // lookup table needed.
  const userId = rcEvent.app_user_id;
  if (!userId) {
    return jsonResponse(200, { received: true, skipped: 'no app_user_id' });
  }

  // Only entitlements this app actually grants access for — in case the
  // RevenueCat project ever grows other products/entitlements this app
  // doesn't know about, don't let those touch the one column every access
  // check reads.
  const entitlementIds = rcEvent.entitlement_ids || [];
  if (entitlementIds.length && !entitlementIds.includes('pro')) {
    return jsonResponse(200, { received: true, skipped: 'unrelated entitlement' });
  }

  let status;
  let cancelAtPeriodEnd = false;
  if (RENEWAL_EVENTS.has(rcEvent.type)) {
    status = rcEvent.period_type === 'TRIAL' || rcEvent.period_type === 'INTRO' ? 'trialing' : 'active';
  } else if (rcEvent.type === 'CANCELLATION') {
    // Mirrors stripe-webhook.js's cancel_at_period_end handling exactly:
    // "will not renew" isn't "access ends now" — RevenueCat (like Stripe)
    // only reports the access actually ending via a later EXPIRATION event,
    // so this app's hasAccess() (status-only) already does the right thing
    // through the paid period with no special-casing needed here either.
    status = 'active';
    cancelAtPeriodEnd = true;
  } else if (rcEvent.type === 'EXPIRATION') {
    status = 'canceled';
  } else if (rcEvent.type === 'BILLING_ISSUE') {
    status = 'past_due';
  } else {
    // NON_RENEWING_PURCHASE, SUBSCRIPTION_PAUSED, TRANSFER, SUBSCRIPTION_EXTENDED,
    // INVOICE_ISSUANCE, etc. — not a status change this app's single-tier
    // subscription model needs to represent yet.
    return jsonResponse(200, { received: true, skipped: 'unhandled event type' });
  }

  const currentPeriodEnd = rcEvent.expiration_at_ms ? new Date(rcEvent.expiration_at_ms).toISOString() : null;

  const upsertRes = await fetch(`${process.env.SUPABASE_URL}/rest/v1/subscriptions`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
      Prefer: 'resolution=merge-duplicates',
    },
    body: JSON.stringify({
      user_id: userId,
      status,
      revenuecat_app_user_id: userId,
      current_period_end: currentPeriodEnd,
      cancel_at_period_end: cancelAtPeriodEnd,
      updated_at: new Date().toISOString(),
    }),
  });

  if (!upsertRes.ok) {
    const detailText = await upsertRes.text();
    let detail;
    try { detail = JSON.parse(detailText); } catch { detail = null; }
    // Postgres error 23503 = foreign key violation — auth.users no longer
    // has this user_id (account was deleted). Nothing to record, and no
    // future delivery would succeed either, so ack instead of retrying.
    if (detail?.code === '23503') {
      return jsonResponse(200, { received: true, skipped: 'user no longer exists' });
    }
    await captureError(new Error('Could not upsert subscription: ' + detailText), { function: 'revenuecat-webhook', userId, eventType: rcEvent.type });
    // Non-2xx tells RevenueCat to retry this delivery later.
    return jsonResponse(500, { error: 'Could not record subscription update.', detail: detailText });
  }

  return jsonResponse(200, { received: true });
}, 'revenuecat-webhook');
