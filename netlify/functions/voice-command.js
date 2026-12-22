// POST { transcript, localDate, localTime, todayStartUtc, todayEndUtc,
//        yesterdayDate, yesterdayStartUtc, yesterdayEndUtc, priorExchanges }
// Auth: Authorization: Bearer <supabase access token>
//
// The wake word is already stripped client-side (see wake-word.js) — this
// function only ever sees the command that followed it. "Today"/"yesterday"
// boundaries are computed client-side (local midnight-to-midnight) and sent
// as both a date (for date-column tables) and a UTC timestamp range (for
// timestamptz-column tables), so this function never has to guess the
// user's time zone or do its own DST-sensitive date math.
//
// All DB writes use the CALLER'S OWN token, not the service-role key — the
// same "insert own"/"delete own" RLS policies every client-side save
// already relies on are the real enforcement here, this function just
// decides *what* to write after validating Claude's response.
const {
  jsonResponse, verifyUser, hasPaidAccess, hasAiConsent, checkAndIncrementFeatureLimit,
  callAnthropic, recordUsageCost, extractJSON, captureError, withErrorReporting,
} = require('./_shared');
const { buildSystemPrompt, validateAndClampResponse, shapeSaveOperations } = require('./voice-command-logic');

const MAX_TRANSCRIPT_LEN = 500;

function restHeaders(token, extra) {
  return {
    apikey: process.env.SUPABASE_ANON_KEY,
    Authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...extra,
  };
}

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`Supabase request failed (${res.status}): ${await res.text().catch(() => '')}`);
  return res.json().catch(() => []);
}

// Pulls today's + yesterday's rows from every loggable table, shaped into
// the {id, table, kind, summary} entries buildSystemPrompt()/
// validateAndClampResponse() expect — this is also the ONLY source of
// "ids the model was shown," which is what makes a "delete" id safe to
// trust later (see deletableIdMap() in voice-command-logic.js).
async function loadContext(auth, body) {
  const base = process.env.SUPABASE_URL;
  const h = restHeaders(auth.token);
  const u = auth.user.id;

  const [foodToday, foodYesterday, liftsToday, liftsYesterday, cardioToday, cardioYesterday, goalsRows, recentLifts] = await Promise.all([
    fetchJson(`${base}/rest/v1/food_logs?user_id=eq.${u}&logged_at=gte.${encodeURIComponent(body.todayStartUtc)}&logged_at=lt.${encodeURIComponent(body.todayEndUtc)}&select=id,food_name,calories,protein_g,carbs_g,fat_g&order=logged_at.asc`, { headers: h }),
    fetchJson(`${base}/rest/v1/food_logs?user_id=eq.${u}&logged_at=gte.${encodeURIComponent(body.yesterdayStartUtc)}&logged_at=lt.${encodeURIComponent(body.todayStartUtc)}&select=id,food_name,calories,protein_g,carbs_g,fat_g&order=logged_at.asc`, { headers: h }),
    fetchJson(`${base}/rest/v1/lifts?user_id=eq.${u}&date=eq.${body.localDate}&select=id,exercise,weight,reps_per_set,seconds_per_set&order=created_at.asc`, { headers: h }),
    fetchJson(`${base}/rest/v1/lifts?user_id=eq.${u}&date=eq.${body.yesterdayDate}&select=id,exercise,weight,reps_per_set,seconds_per_set&order=created_at.asc`, { headers: h }),
    fetchJson(`${base}/rest/v1/conditioning_log?user_id=eq.${u}&date=eq.${body.localDate}&select=id,drill,metric_type,duration_s,distance_m`, { headers: h }),
    fetchJson(`${base}/rest/v1/conditioning_log?user_id=eq.${u}&date=eq.${body.yesterdayDate}&select=id,drill,metric_type,duration_s,distance_m`, { headers: h }),
    fetchJson(`${base}/rest/v1/goals?user_id=eq.${u}&select=calories,protein_g,carbs_g,fat_g`, { headers: h }),
    // Last 25 lift rows across all time, reduced below to one most-recent
    // session per exercise — "recent exercise" context, not full history.
    fetchJson(`${base}/rest/v1/lifts?user_id=eq.${u}&select=exercise,weight,reps_per_set,date&order=date.desc&limit=25`, { headers: h }),
  ]);

  const foodSummary = (f) => `${f.food_name} — ${f.calories} kcal, ${f.protein_g}g protein`;
  const liftSummary = (l) => `${l.exercise} ${(l.reps_per_set || []).map((r, i) => (l.seconds_per_set?.[i] ? `${l.seconds_per_set[i]}s` : `${l.weight}x${r}`)).join(', ')}`;
  const cardioSummary = (c) => c.metric_type === 'distance' ? `${c.drill} — ${(c.distance_m / 1609.34).toFixed(1)} mi` : `${c.drill} — ${Math.round(c.duration_s / 60)} min`;

  const todayEntries = [
    ...foodToday.map((f) => ({ id: f.id, table: 'food_logs', kind: 'food', summary: foodSummary(f) })),
    ...liftsToday.map((l) => ({ id: l.id, table: 'lifts', kind: 'lift', summary: liftSummary(l) })),
    ...cardioToday.map((c) => ({ id: c.id, table: 'conditioning_log', kind: 'cardio', summary: cardioSummary(c) })),
  ];
  const yesterdayEntries = [
    ...foodYesterday.map((f) => ({ id: f.id, table: 'food_logs', kind: 'food', summary: foodSummary(f) })),
    ...liftsYesterday.map((l) => ({ id: l.id, table: 'lifts', kind: 'lift', summary: liftSummary(l) })),
    ...cardioYesterday.map((c) => ({ id: c.id, table: 'conditioning_log', kind: 'cardio', summary: cardioSummary(c) })),
  ];

  const todayTotals = foodToday.reduce((acc, f) => ({
    calories: acc.calories + (f.calories || 0), protein_g: acc.protein_g + (f.protein_g || 0),
    carbs_g: acc.carbs_g + (f.carbs_g || 0), fat_g: acc.fat_g + (f.fat_g || 0),
  }), { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 });

  const lastSessionByExercise = {};
  for (const l of recentLifts) {
    if (lastSessionByExercise[l.exercise]) continue; // already-seen = more recent (query is date desc)
    lastSessionByExercise[l.exercise] = `${(l.reps_per_set || []).map((r) => `${l.weight}x${r}`).join(', ')} on ${l.date}`;
  }

  return {
    localDate: body.localDate,
    localTime: body.localTime || '',
    todayEntries, yesterdayEntries, todayTotals,
    goals: goalsRows[0] || {},
    lastSessionByExercise,
    priorExchanges: Array.isArray(body.priorExchanges) ? body.priorExchanges.slice(-2) : [],
  };
}

// Executes ops in order against the user's own tables. If one fails partway
// through, best-effort reverses everything this call already committed
// (delete what it inserted, re-insert what it deleted, preserving the
// original id) before returning an error — there's no multi-table
// transaction available over plain PostgREST, so this is a compensating
// rollback, not a real one; it's documented as such rather than presented
// as atomic.
async function applyOperations(ops, auth) {
  const base = process.env.SUPABASE_URL;
  const committed = [];
  try {
    for (const op of ops) {
      const h = restHeaders(auth.token, { Prefer: 'return=representation' });
      if (op.action === 'insert') {
        const res = await fetch(`${base}/rest/v1/${op.table}`, {
          method: 'POST', headers: h, body: JSON.stringify({ user_id: auth.user.id, ...op.data }),
        });
        if (!res.ok) throw new Error(`Insert into ${op.table} failed: ${await res.text().catch(() => '')}`);
        const [row] = await res.json();
        committed.push({ action: 'insert', table: op.table, id: row.id, row });
      } else if (op.action === 'delete') {
        const res = await fetch(`${base}/rest/v1/${op.table}?id=eq.${op.id}&user_id=eq.${auth.user.id}`, {
          method: 'DELETE', headers: h,
        });
        if (!res.ok) throw new Error(`Delete from ${op.table} failed: ${await res.text().catch(() => '')}`);
        const rows = await res.json().catch(() => []);
        if (rows[0]) committed.push({ action: 'delete', table: op.table, id: op.id, row: rows[0] });
      }
    }
    return { ok: true, committed };
  } catch (err) {
    // Reverse whatever already succeeded, best-effort, in reverse order.
    for (const done of committed.reverse()) {
      try {
        const h = restHeaders(auth.token);
        if (done.action === 'insert') {
          await fetch(`${base}/rest/v1/${done.table}?id=eq.${done.id}&user_id=eq.${auth.user.id}`, { method: 'DELETE', headers: h });
        } else {
          await fetch(`${base}/rest/v1/${done.table}`, { method: 'POST', headers: h, body: JSON.stringify(done.row) });
        }
      } catch (rollbackErr) {
        await captureError(rollbackErr, { function: 'voice-command', step: 'rollback', userId: auth.user.id });
      }
    }
    return { ok: false, error: err };
  }
}

exports.handler = withErrorReporting(async (event) => {
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });

  const auth = await verifyUser(event);
  if (!auth) return jsonResponse(401, { error: 'Sign in required.' });

  if (!(await hasPaidAccess(auth.user.id, auth.token))) {
    return jsonResponse(402, { error: 'Voice logging is a paid feature — start your free trial or subscribe to use it.', upgradeRequired: true });
  }
  if (!(await hasAiConsent(auth.user.id, auth.token))) {
    return jsonResponse(403, { error: "Agree to Krafft's AI data-use consent to use this feature.", consentRequired: true });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body.' });
  }

  const transcript = (body.transcript || '').trim();
  if (!transcript) return jsonResponse(400, { error: 'Missing "transcript".' });
  if (transcript.length > MAX_TRANSCRIPT_LEN) return jsonResponse(400, { error: 'Transcript too long.' });
  if (!body.localDate || !body.todayStartUtc || !body.todayEndUtc || !body.yesterdayStartUtc || !body.yesterdayEndUtc || !body.yesterdayDate) {
    return jsonResponse(400, { error: 'Missing local date/time context.' });
  }

  const rateLimit = await checkAndIncrementFeatureLimit(auth.user.id, auth.token, 'voice');
  if (!rateLimit.ok) return jsonResponse(rateLimit.status || 500, { error: rateLimit.message });

  let context;
  try {
    context = await loadContext(auth, body);
  } catch (err) {
    await captureError(err, { function: 'voice-command', step: 'load-context', userId: auth.user.id });
    return jsonResponse(502, { error: 'Could not load your data right now.' });
  }

  try {
    const { text, model, inputTokens, outputTokens } = await callAnthropic({
      system: buildSystemPrompt(context),
      messages: [{ role: 'user', content: transcript }],
      maxTokens: 600,
    });
    await recordUsageCost(auth.user.id, auth.token, { model, inputTokens, outputTokens });

    const parsed = extractJSON(text);
    const validated = validateAndClampResponse(parsed, context);
    const ops = shapeSaveOperations(validated, context);

    const result = await applyOperations(ops, auth);
    if (!result.ok) {
      await captureError(result.error, { function: 'voice-command', step: 'apply-operations', userId: auth.user.id });
      return jsonResponse(502, { error: 'Could not save that — nothing was changed.' });
    }

    return jsonResponse(200, { reply: validated.reply, committed: result.committed, remaining: rateLimit.remaining });
  } catch (err) {
    await captureError(err, { function: 'voice-command', userId: auth.user.id });
    return jsonResponse(502, { error: 'Could not process that right now.', detail: String(err.message || err) });
  }
}, 'voice-command');
