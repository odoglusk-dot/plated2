-- Phase 43: per-set weight for a single logged exercise entry ------------
-- Lets one lifts row represent a pyramid/drop set (a different weight on
-- each set) instead of assuming the same weight across every set in the
-- row. Parallel to reps_per_set (same length/index alignment) and
-- nullable with no default, so every existing row — and any insert that
-- never sets it — keeps meaning exactly what it always meant: `weight` is
-- still read everywhere else in the app (PR tracking, e1RM, volume,
-- charts, weekly hard sets, muscle map, monthly recaps) as this row's
-- single working weight, unaffected by this column. The edit flow in
-- index.html keeps that column in sync as the heaviest set in
-- weight_per_set whenever it saves one, so `weight` stays meaningful on
-- its own for every one of those readers even when this column is set.
alter table lifts add column if not exists weight_per_set numeric[];

-- A timed hold (plank, wall-sit) has no rep count — its duration goes
-- here instead, parallel to reps_per_set, with reps_per_set[i] left at 0
-- for a set recorded this way. Same nullable/additive reasoning.
alter table lifts add column if not exists seconds_per_set numeric[];
