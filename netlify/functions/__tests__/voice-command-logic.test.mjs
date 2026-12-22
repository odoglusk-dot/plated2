import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAndClampResponse, shapeSaveOperations, buildSystemPrompt } from '../voice-command-logic.js';

const baseContext = () => ({
  localDate: '2026-12-22',
  localTime: '7:15 PM',
  todayEntries: [{ id: 'food-1', table: 'food_logs', kind: 'food', summary: 'Protein shake, 1 scoop — 120 kcal' }],
  yesterdayEntries: [{ id: 'lift-1', table: 'lifts', kind: 'lift', summary: 'Bench Press 185x8' }],
  todayTotals: { calories: 400, protein_g: 30, carbs_g: 40, fat_g: 10 },
  goals: { calories: 2400, protein_g: 180, carbs_g: 250, fat_g: 70 },
  lastSessionByExercise: { 'Bench Press': '185x8 on Dec 20' },
  priorExchanges: [],
});

// Each test below hand-writes the Claude JSON reply a correctly-instructed
// model would plausibly return for the given spoken command (Claude itself
// is never called in these tests), then runs it through the same
// validate -> shape pipeline the real handler uses.

test('"three eggs and toast" -> two food adds', () => {
  const mockReply = {
    reply: 'Logged three eggs and toast, about 330 calories.',
    add: [
      { type: 'food', name: 'Three eggs', kcal: 215, p: 19, c: 1, f: 14 },
      { type: 'food', name: 'Toast, 1 slice', kcal: 80, p: 3, c: 15, f: 1 },
    ],
    delete: [],
  };
  const v = validateAndClampResponse(mockReply, baseContext());
  const ops = shapeSaveOperations(v, baseContext());
  assert.equal(ops.length, 2);
  assert.ok(ops.every((o) => o.action === 'insert' && o.table === 'food_logs' && o.data.source === 'ai_voice'));
});

test('"bench 225 for 5, 5 and 4" -> one lift, three sets', () => {
  const mockReply = {
    reply: 'Logged bench press, 225 for 5, 5, and 4.',
    add: [{ type: 'lift', name: 'Bench Press', sets: [{ w: 225, r: 5, s: 0 }, { w: 225, r: 5, s: 0 }, { w: 225, r: 4, s: 0 }] }],
    delete: [],
  };
  const v = validateAndClampResponse(mockReply, baseContext());
  const ops = shapeSaveOperations(v, baseContext());
  assert.equal(ops.length, 1);
  assert.equal(ops[0].table, 'lifts');
  assert.deepEqual(ops[0].data.weight_per_set, [225, 225, 225]);
  assert.deepEqual(ops[0].data.reps_per_set, [5, 5, 4]);
  assert.equal(ops[0].data.weight, 225);
  assert.equal(ops[0].data.seconds_per_set, null);
  assert.equal(ops[0].data.date, '2026-12-22');
});

test('"12 pull-ups, then 10" -> bodyweight lift, two sets', () => {
  const mockReply = {
    reply: 'Logged pull-ups, 12 then 10.',
    add: [{ type: 'lift', name: 'Pull-Up', sets: [{ w: 0, r: 12, s: 0 }, { w: 0, r: 10, s: 0 }] }],
    delete: [],
  };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.equal(ops[0].data.weight, 0);
  assert.deepEqual(ops[0].data.reps_per_set, [12, 10]);
});

test('"three planks, 45 seconds each" -> timed hold sets, not reps', () => {
  const mockReply = {
    reply: 'Logged three 45-second planks.',
    add: [{ type: 'lift', name: 'Plank', sets: [{ w: 0, r: 0, s: 45 }, { w: 0, r: 0, s: 45 }, { w: 0, r: 0, s: 45 }] }],
    delete: [],
  };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.deepEqual(ops[0].data.seconds_per_set, [45, 45, 45]);
  assert.deepEqual(ops[0].data.reps_per_set, [0, 0, 0]);
});

test('"Bulgarian split squats, 40s, 3 sets of 10" -> 40 lb per dumbbell, not 40 seconds', () => {
  const mockReply = {
    reply: 'Logged Bulgarian split squats, 40s for 3 sets of 10.',
    add: [{ type: 'lift', name: 'Bulgarian Split Squat', sets: [{ w: 40, r: 10, s: 0 }, { w: 40, r: 10, s: 0 }, { w: 40, r: 10, s: 0 }] }],
    delete: [],
  };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.deepEqual(ops[0].data.weight_per_set, [40, 40, 40]);
  assert.equal(ops[0].data.seconds_per_set, null);
});

test('"soccer practice for 90 minutes" -> cardio by time', () => {
  const mockReply = { reply: 'Logged 90 minutes of soccer practice.', add: [{ type: 'cardio', name: 'Soccer practice', min: 90, mi: 0 }], delete: [] };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.equal(ops[0].table, 'conditioning_log');
  assert.equal(ops[0].data.metric_type, 'time');
  assert.equal(ops[0].data.duration_s, 5400);
});

test('"make that two scoops, not one" -> delete + replace, same id scoping', () => {
  const mockReply = {
    reply: 'Updated to two scoops of protein.',
    add: [{ type: 'food', name: 'Protein shake, 2 scoops', kcal: 240, p: 48, c: 4, f: 2 }],
    delete: ['food-1'],
  };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.equal(ops.length, 2);
  assert.ok(ops.some((o) => o.action === 'delete' && o.id === 'food-1' && o.table === 'food_logs'));
  assert.ok(ops.some((o) => o.action === 'insert' && o.data.food_name === 'Protein shake, 2 scoops'));
});

test('"how much protein do I have left?" -> no add/delete, just a reply', () => {
  const mockReply = { reply: "You've had 30 of your 180 gram protein goal today — 150 to go.", add: [], delete: [] };
  const v = validateAndClampResponse(mockReply, baseContext());
  assert.equal(v.add.length, 0);
  assert.equal(v.delete.length, 0);
  assert.match(v.reply, /150/);
});

test('"delete the last one" -> delete only, no add', () => {
  const mockReply = { reply: 'Removed that entry.', add: [], delete: ['food-1'] };
  const ops = shapeSaveOperations(validateAndClampResponse(mockReply, baseContext()), baseContext());
  assert.equal(ops.length, 1);
  assert.equal(ops[0].action, 'delete');
});

test('rejects a delete id that was never shown to the model (not this user\'s / not in context)', () => {
  const mockReply = { reply: 'Removed that.', add: [], delete: ["someone-elses-row-id"] };
  const v = validateAndClampResponse(mockReply, baseContext());
  assert.equal(v.delete.length, 0);
});

test('drops an invalid add item instead of saving garbage', () => {
  const mockReply = {
    reply: 'Logged it.',
    add: [
      { type: 'food', name: '', kcal: 200 }, // no name -> dropped
      { type: 'weight', lb: 'not a number' }, // not clampable -> dropped
      { type: 'food', name: 'Banana', kcal: 105, p: 1, c: 27, f: 0 }, // valid -> kept
    ],
    delete: [],
  };
  const v = validateAndClampResponse(mockReply, baseContext());
  assert.equal(v.add.length, 1);
  assert.equal(v.add[0].name, 'Banana');
});

test('clamps an out-of-range number rather than saving it as-is', () => {
  const mockReply = { reply: 'Logged it.', add: [{ type: 'food', name: 'Mega meal', kcal: 999999, p: 0, c: 0, f: 0 }], delete: [] };
  const v = validateAndClampResponse(mockReply, baseContext());
  assert.equal(v.add[0].kcal, 5000);
});

test('caps additions at 20 even if the model returns more', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ type: 'water', oz: 8 + i }));
  const v = validateAndClampResponse({ reply: 'ok', add: many, delete: [] }, baseContext());
  assert.equal(v.add.length, 20);
});

test('system prompt includes the local date, not a hardcoded one', () => {
  const prompt = buildSystemPrompt(baseContext());
  assert.match(prompt, /2026-12-22/);
});

test('system prompt carries prior exchanges for corrections', () => {
  const ctx = baseContext();
  ctx.priorExchanges = [{ transcript: 'protein shake one scoop', reply: 'Logged one scoop.' }];
  const prompt = buildSystemPrompt(ctx);
  assert.match(prompt, /protein shake one scoop/);
});
