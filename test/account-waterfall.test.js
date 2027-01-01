import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAccountPlan, createDeskToolAuth, runAccountWaterfall } from '../src/account-waterfall.js';

const full = {
  VOICE_API_KEY: 'a', VOICE_AGENT_ID: 'x', VOICE_API_KEY_SECONDARY: 'b', VOICE_AGENT_ID_SECONDARY: 'y', GEMINI_API_KEY: 'g',
};

test('plan order is primary, secondary, gemini live', () => {
  assert.deepEqual(buildAccountPlan(full).eligible.map(s => s.id), ['elevenlabs-primary', 'elevenlabs-secondary', 'gemini-live']);
});

test('unconfigured slots are skipped', () => {
  const plan = buildAccountPlan({ GEMINI_API_KEY: 'g', VOICE_API_KEY: 'a' });
  assert.deepEqual(plan.eligible.map(s => s.id), ['gemini-live']);
  assert.equal(plan.skipped.length, 2);
});

test('waterfall falls through both accounts to gemini live', async () => {
  const tried = [];
  const result = await runAccountWaterfall(buildAccountPlan(full), async slot => {
    tried.push(slot.id);
    if (slot.provider === 'elevenlabs') throw new Error('quota');
    return 'connected';
  });
  assert.deepEqual(tried, ['elevenlabs-primary', 'elevenlabs-secondary', 'gemini-live']);
  assert.equal(result.provider, 'gemini-live');
  assert.equal(result.usedFallback, true);
});

test('desk tool auth accepts rotated tokens only', () => {
  const auth = createDeskToolAuth({ EXTERNAL_DESK_TOOL_TOKENS: 'old-token, new-token' });
  assert.equal(auth.check({ authorization: 'Bearer new-token' }).ok, true);
  assert.equal(auth.check({ authorization: 'Bearer nope' }).code, 'bad_token');
  assert.equal(auth.check({}).code, 'missing_token');
  assert.equal(createDeskToolAuth({}).check({ authorization: 'Bearer x' }).code, 'not_configured');
});
