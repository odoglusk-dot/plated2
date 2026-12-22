// Pure logic for the voice logger: system prompt, response validation, and
// shaping a validated response into concrete table writes. Deliberately
// has no Supabase/Anthropic/HTTP calls in it, so it's testable with plain
// `node:test` and a hand-written mock Claude reply — see
// voice-command-logic.test.mjs. voice-command.js (the actual handler) is
// the only thing that imports this *and* talks to the network.

const MAX_ADDITIONS = 20;

function clamp(n, lo, hi) {
  n = Number(n);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
}

function isNonEmptyString(s, maxLen) {
  return typeof s === 'string' && s.trim().length > 0 && s.trim().length <= maxLen;
}

// `context` (built server-side, see voice-command.js) shapes the prompt:
// {
//   localDate, localTime,
//   todayEntries: [{id, kind, summary}], yesterdayEntries: [...],
//   todayTotals: {calories, protein_g, carbs_g, fat_g},
//   goals: {calories, protein_g, carbs_g, fat_g},
//   lastSessionByExercise: {exerciseName: "135x8, 145x6 on Dec 20"},
//   priorExchanges: [{transcript, reply}, ...]  (last two, client-supplied)
// }
function buildSystemPrompt(context) {
  const entryLines = (label, entries) =>
    entries && entries.length
      ? `${label}:\n` + entries.map((e) => `- [${e.id}] ${e.kind}: ${e.summary}`).join('\n')
      : `${label}: (none logged)`;

  const totals = context.todayTotals || {};
  const goals = context.goals || {};
  const lastSessions = context.lastSessionByExercise && Object.keys(context.lastSessionByExercise).length
    ? Object.entries(context.lastSessionByExercise).map(([ex, s]) => `- ${ex}: ${s}`).join('\n')
    : '(no recent lift history)';
  const priorExchanges = (context.priorExchanges || []).slice(-2)
    .map((e, i) => `Exchange ${i + 1} — user said: "${e.transcript}" / you replied: "${e.reply}"`)
    .join('\n') || '(none — this is the first exchange)';

  return `You are Krafft's voice logging assistant. The user spoke a command after a wake word that has
already been stripped out — you only see what came after it. The text came from speech recognition, so
fix obvious mishearings ("bench to 25" is bench 225, "way protein" is whey) using context and common sense.

It is ${context.localDate} ${context.localTime || ''} in the user's own local time zone. Use this date,
not any other, for "today".

${entryLines('TODAY\u2019S ENTRIES', context.todayEntries)}

${entryLines('YESTERDAY\u2019S ENTRIES', context.yesterdayEntries)}

TODAY'S TOTALS: ${totals.calories ?? 0} kcal, ${totals.protein_g ?? 0}g protein, ${totals.carbs_g ?? 0}g carbs, ${totals.fat_g ?? 0}g fat.
DAILY GOALS: ${goals.calories ?? '?'} kcal, ${goals.protein_g ?? '?'}g protein, ${goals.carbs_g ?? '?'}g carbs, ${goals.fat_g ?? '?'}g fat.

RECENT LIFT HISTORY (most recent session per exercise):
${lastSessions}

RECENT CONVERSATION (so "make that two scoops, not one" and similar corrections make sense):
${priorExchanges}

Respond with ONLY a JSON object, no markdown fences, no prose, in exactly this shape:
{"reply": string, "add": [...], "delete": ["entry id", ...]}

Rules for "add" items — one object per item, "type" is one of "food", "lift", "cardio", "water", "weight":
- food: {"type":"food","name":string,"kcal":number,"p":number,"c":number,"f":number} — one entry per
  distinct food, realistic macros for the stated amount, a normal single serving if no amount is given.
- lift: {"type":"lift","name":string,"sets":[{"w":number,"r":number,"s":number}, ...]} — accept any
  strength, bodyweight, core, plyometric, mobility, or machine exercise; one object in "sets" per set.
  "w" is pounds (0 for bodyweight — never omit it). "r" is reps. "s" is seconds for a timed hold (planks,
  wall-sits) with "r" at 0 for that set. Dumbbell weight is the weight of ONE dumbbell — "40s" right after
  a dumbbell exercise means 40 lb each, not 40 seconds. Convert kg to lb. Match an existing exercise name
  from recent history above when it's clearly the same movement; otherwise use its usual name, or the
  user's own words if you don't know it.
- cardio: {"type":"cardio","name":string,"min":number,"mi":number} — any sport, class, or practice. Use
  0 for whichever of min/mi doesn't apply.
- water: {"type":"water","oz":number}
- weight: {"type":"weight","lb":number} — body weight, converted to lb if given in kg.

Corrections: to correct an entry, put its id in "delete" and add a full replacement in "add" — never
leave half a correction applied. Delete only what the user actually asked to change or remove, using the
ids listed above (never invent an id, never delete something not shown to you).

If reps, sets, or time are missing, or the request is unclear or incomplete, add nothing and ask one
short clarifying question in "reply" instead of guessing.

For a question about their own data ("how much protein do I have left?"), answer from TODAY'S TOTALS and
DAILY GOALS above and add nothing.

"reply" is spoken out loud: keep it under 25 words, plain and friendly, no emoji. State what was logged
and its key number. Never comment on whether the amount is too much or too little.`;
}

// Builds a Set of ids that are legitimately deletable — exactly the ids
// this request's context actually showed the model, scoped to this user by
// construction (voice-command.js only ever puts this user's own rows in
// context). Anything else in a "delete" array is rejected outright, per
// spec: "confirm that every id to delete belongs to this user and was in
// the context you sent."
function deletableIdMap(context) {
  const map = new Map(); // id -> table
  for (const e of context.todayEntries || []) map.set(e.id, e.table);
  for (const e of context.yesterdayEntries || []) map.set(e.id, e.table);
  return map;
}

function validateAddItem(item) {
  if (!item || typeof item !== 'object') return null;
  switch (item.type) {
    case 'food': {
      if (!isNonEmptyString(item.name, 200)) return null;
      const kcal = clamp(item.kcal, 0, 5000);
      if (kcal === null) return null;
      return {
        type: 'food', name: item.name.trim(), kcal,
        p: clamp(item.p, 0, 500) ?? 0, c: clamp(item.c, 0, 500) ?? 0, f: clamp(item.f, 0, 500) ?? 0,
      };
    }
    case 'lift': {
      if (!isNonEmptyString(item.name, 100)) return null;
      if (!Array.isArray(item.sets) || !item.sets.length) return null;
      const sets = item.sets.slice(0, 20).map((s) => ({
        w: clamp(s?.w, 0, 2000) ?? 0,
        r: clamp(s?.r, 0, 100) ?? 0,
        s: clamp(s?.s, 0, 3600) ?? 0,
      })).filter((s) => s.r > 0 || s.s > 0); // a set with neither reps nor a hold time isn't a set
      if (!sets.length) return null;
      return { type: 'lift', name: item.name.trim(), sets };
    }
    case 'cardio': {
      if (!isNonEmptyString(item.name, 100)) return null;
      const min = clamp(item.min, 0, 600) ?? 0;
      const mi = clamp(item.mi, 0, 200) ?? 0;
      if (min <= 0 && mi <= 0) return null;
      return { type: 'cardio', name: item.name.trim(), min, mi };
    }
    case 'water': {
      const oz = clamp(item.oz, 0, 200);
      if (oz === null || oz <= 0) return null;
      return { type: 'water', oz };
    }
    case 'weight': {
      const lb = clamp(item.lb, 50, 800);
      if (lb === null) return null;
      return { type: 'weight', lb };
    }
    default:
      return null;
  }
}

// Returns { reply, add, delete } with every item validated/clamped/dropped,
// or throws nothing — callers get back something always safe to act on
// (an empty add/delete array in the worst case).
function validateAndClampResponse(parsed, context) {
  const reply = isNonEmptyString(parsed?.reply, 2000) ? parsed.reply.trim() : "Sorry, I didn't catch that.";

  const rawAdd = Array.isArray(parsed?.add) ? parsed.add.slice(0, MAX_ADDITIONS) : [];
  const add = rawAdd.map(validateAddItem).filter(Boolean);

  const deletable = deletableIdMap(context);
  const rawDelete = Array.isArray(parsed?.delete) ? parsed.delete : [];
  const del = rawDelete
    .filter((id) => typeof id === 'string' && deletable.has(id))
    .map((id) => ({ id, table: deletable.get(id) }));

  return { reply, add, delete: del };
}

// avgReps()-equivalent (see index.html) — duplicated here on purpose:
// this module has zero imports from the client bundle by design, so it
// stays testable and deployable standalone as a Netlify function.
function avg(nums) {
  if (!nums.length) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

// Converts a validated response into concrete table operations. Mirrors
// the client's own save shapes exactly (logFood()'s columns, lifts'
// weight_per_set/reps_per_set/seconds_per_set convention from the per-set
// editing feature, etc.) so a voice-logged entry is indistinguishable from
// a manual one to every downstream reader (PRs, charts, streaks, history).
function shapeSaveOperations(validated, context) {
  const ops = [];
  for (const d of validated.delete) {
    ops.push({ action: 'delete', table: d.table, id: d.id });
  }
  for (const item of validated.add) {
    if (item.type === 'food') {
      ops.push({
        action: 'insert', table: 'food_logs',
        data: {
          food_name: item.name, calories: item.kcal, protein_g: item.p, carbs_g: item.c, fat_g: item.f,
          source: 'ai_voice',
        },
      });
    } else if (item.type === 'lift') {
      const weightPerSet = item.sets.map((s) => s.w);
      const repsPerSet = item.sets.map((s) => s.r);
      const secondsPerSet = item.sets.some((s) => s.s > 0) ? item.sets.map((s) => s.s) : null;
      ops.push({
        action: 'insert', table: 'lifts',
        data: {
          exercise: item.name,
          weight: Math.max(...weightPerSet),
          weight_per_set: weightPerSet,
          sets: item.sets.length,
          reps_per_set: repsPerSet,
          seconds_per_set: secondsPerSet,
          reps: Math.round(avg(repsPerSet) * 10) / 10,
          date: context.localDate,
        },
      });
    } else if (item.type === 'cardio') {
      const useDistance = item.mi > 0;
      ops.push({
        action: 'insert', table: 'conditioning_log',
        data: {
          drill: item.name,
          metric_type: useDistance ? 'distance' : 'time',
          distance_m: useDistance ? Math.round(item.mi * 1609.34) : null,
          duration_s: useDistance ? null : Math.round(item.min * 60),
          date: context.localDate,
        },
      });
    } else if (item.type === 'water') {
      ops.push({ action: 'insert', table: 'water_logs', data: { amount_oz: item.oz } });
    } else if (item.type === 'weight') {
      ops.push({ action: 'insert', table: 'weight_log', data: { logged_date: context.localDate, weight_lb: item.lb } });
    }
  }
  return ops;
}

module.exports = { buildSystemPrompt, validateAndClampResponse, shapeSaveOperations, MAX_ADDITIONS };
