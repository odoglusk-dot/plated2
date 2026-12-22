import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handler } from '../voice-command.js';

// These two cases are reachable with zero network access — both are
// rejected before voice-command.js ever calls out to Supabase/Anthropic,
// so they're safe to run as a plain unit test anywhere, including CI with
// no credentials configured.
//
// The "unsubscribed user" half of "signed-out and unsubscribed users can't
// call the function" is enforced by the hasPaidAccess() check right after
// auth (see voice-command.js) but isn't covered by an automated test here —
// exercising it needs either a live Supabase project or module-level
// mocking of _shared.js that this repo has no existing harness for. Treat
// it as code-reviewed, not test-covered.

test('rejects a non-POST request', async () => {
  const res = await handler({ httpMethod: 'GET', headers: {} });
  assert.equal(res.statusCode, 405);
});

test('rejects a request with no Authorization header (signed out)', async () => {
  const res = await handler({ httpMethod: 'POST', headers: {}, body: '{}' });
  assert.equal(res.statusCode, 401);
  assert.match(JSON.parse(res.body).error, /sign in/i);
});

test('rejects a request with a malformed Authorization header (signed out)', async () => {
  const res = await handler({ httpMethod: 'POST', headers: { authorization: 'NotBearer whatever' }, body: '{}' });
  assert.equal(res.statusCode, 401);
});
