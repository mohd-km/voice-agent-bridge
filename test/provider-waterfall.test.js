import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createProviderWaterfall,
  resolveProviderPlan,
  runStartupWaterfall,
} from '../src/provider-waterfall.js';

test('resolveProviderPlan orders providers per lane and filters unconfigured or denied providers', () => {
  const ownerPlan = resolveProviderPlan('owner', {
    configured: { 'gemini-live': true, elevenlabs: true },
  });
  assert.equal(ownerPlan.lane, 'owner');
  assert.deepEqual(ownerPlan.order, ['gemini-live', 'elevenlabs']);
  assert.deepEqual(ownerPlan.eligible, ['gemini-live', 'elevenlabs']);
  assert.deepEqual(ownerPlan.skipped, []);

  const outboundPlan = resolveProviderPlan('outbound', {
    configured: { elevenlabs: false, 'gemini-live': true },
  });
  assert.equal(outboundPlan.lane, 'outbound');
  assert.deepEqual(outboundPlan.eligible, ['gemini-live']);
  assert.deepEqual(outboundPlan.skipped, [{ provider: 'elevenlabs', reason: 'unconfigured' }]);

  const deniedPlan = resolveProviderPlan('guest', {
    configured: { elevenlabs: true, 'gemini-live': true },
    readiness: { elevenlabs: { status: 'denied' } },
  });
  assert.deepEqual(deniedPlan.eligible, ['gemini-live']);
  assert.deepEqual(deniedPlan.skipped, [{ provider: 'elevenlabs', reason: 'denied' }]);
});

test('runStartupWaterfall fails over deterministically at startup and supports abort signals', async () => {
  const events = [];
  const res = await runStartupWaterfall(
    ['gemini-live', 'elevenlabs'],
    async provider => {
      if (provider === 'gemini-live') throw new Error('quota exceeded');
      return { sessionId: `sess-${provider}` };
    },
    {
      onAttempt: provider => events.push(`attempt:${provider}`),
      onFailure: provider => events.push(`fail:${provider}`),
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.provider, 'elevenlabs');
  assert.equal(res.usedFallback, true);
  assert.equal(res.fallbackReason, 'quota exceeded');
  assert.deepEqual(events, ['attempt:gemini-live', 'fail:gemini-live', 'attempt:elevenlabs']);

  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(
    () => runStartupWaterfall(['gemini-live'], async () => ({}), { signal: controller.signal }),
    /cancelled/,
  );
});

test('createProviderWaterfall tracks failure cooldowns, skips cooling providers, and recovers after cooldown', async () => {
  let clock = 1_000_000;
  const telemetry = [];
  const waterfall = createProviderWaterfall({
    cooldownMs: 30_000,
    failureThreshold: 1,
    now: () => clock,
  });

  // First call: primary fails -> falls back to elevenlabs -> gemini-live enters cooldown.
  const first = await waterfall.connect(
    'owner',
    async provider => {
      if (provider === 'gemini-live') throw new Error('upstream 503');
      return { connected: provider };
    },
    { onTelemetry: ev => telemetry.push(ev) },
  );
  assert.equal(first.provider, 'elevenlabs');
  assert.equal(first.usedFallback, true);
  assert.equal(waterfall.getHealth('gemini-live').status, 'cooldown');
  assert.equal(waterfall.getHealth('elevenlabs').status, 'healthy');
  assert.equal(telemetry[0].type, 'provider_waterfall');

  // Second call within cooldown skips gemini-live immediately without attempting it.
  const attempted = [];
  const second = await waterfall.connect(
    'owner',
    async provider => {
      attempted.push(provider);
      return { connected: provider };
    },
  );
  assert.equal(second.provider, 'elevenlabs');
  assert.deepEqual(attempted, ['elevenlabs']);
  assert.equal(second.plan.skipped[0].provider, 'gemini-live');
  assert.equal(second.plan.skipped[0].reason, 'cooldown');

  // Advance clock past cooldown: gemini-live recovers to healthy primary.
  clock += 31_000;
  const thirdAttempted = [];
  const third = await waterfall.connect(
    'owner',
    async provider => {
      thirdAttempted.push(provider);
      return { connected: provider };
    },
  );
  assert.equal(third.provider, 'gemini-live');
  assert.deepEqual(thirdAttempted, ['gemini-live']);
  assert.equal(waterfall.getHealth('gemini-live').status, 'healthy');
});

test('createProviderWaterfall probes earliest-expiring cooling provider when all providers are in cooldown', async () => {
  let clock = 5_000_000;
  const waterfall = createProviderWaterfall({
    cooldownMs: 60_000,
    failureThreshold: 1,
    allowHalfOpenFallback: true,
    now: () => clock,
  });

  waterfall.markFailure('gemini-live', new Error('err 1'), clock);
  clock += 5_000;
  waterfall.markFailure('elevenlabs', new Error('err 2'), clock);

  const plan = waterfall.resolvePlan('outbound');
  assert.equal(plan.halfOpenProbe, true);
  // gemini-live failed earlier, so its cooldown expires sooner and it is probed first.
  assert.deepEqual(plan.eligible, ['gemini-live', 'elevenlabs']);

  const recovered = await waterfall.connect('outbound', async provider => ({ provider }));
  assert.equal(recovered.provider, 'gemini-live');
  assert.equal(waterfall.getHealth('gemini-live').status, 'healthy');
});

test('createProviderWaterfall respects failureThreshold > 1 and emits failure telemetry when all fail', async () => {
  let clock = 2_000_000;
  const telemetry = [];
  const waterfall = createProviderWaterfall({
    cooldownMs: 60_000,
    failureThreshold: 2,
    allowHalfOpenFallback: false,
    now: () => clock,
  });

  waterfall.markFailure('elevenlabs', new Error('blip 1'), clock);
  assert.equal(waterfall.getHealth('elevenlabs').status, 'degraded');

  // Still eligible because failureThreshold is 2.
  assert.deepEqual(waterfall.resolvePlan('guest').eligible, ['elevenlabs', 'gemini-live']);

  // Second consecutive failure puts it into cooldown.
  waterfall.markFailure('elevenlabs', new Error('blip 2'), clock + 100);
  assert.equal(waterfall.getHealth('elevenlabs').status, 'cooldown');
  assert.deepEqual(waterfall.resolvePlan('guest').eligible, ['gemini-live']);

  await assert.rejects(
    () => waterfall.connect(
      'guest',
      async () => { throw new Error('gemini down'); },
      { onTelemetry: ev => telemetry.push(ev) },
    ),
    err => {
      assert.match(err.message, /All voice providers failed/);
      assert.equal(err.telemetry.type, 'provider_waterfall_failed');
      return true;
    },
  );
  assert.equal(telemetry.at(-1).type, 'provider_waterfall_failed');
});
