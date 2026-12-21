import assert from 'node:assert/strict';
import test from 'node:test';
import { readConfig } from '../src/config.js';
import {
  connectWithFailover,
  DEFAULT_LANE_ROUTING,
  normalizeLane,
  parseLaneRouting,
  resolveLaneRoute,
} from '../src/routing.js';

test('DEFAULT_LANE_ROUTING routes owner to gemini-live->elevenlabs and external/outbound/guest to elevenlabs->gemini-live', () => {
  const owner = resolveLaneRoute('owner');
  assert.equal(owner.primary, 'gemini-live');
  assert.equal(owner.fallback, 'elevenlabs');
  assert.deepEqual(owner.chain, ['gemini-live', 'elevenlabs']);

  for (const lane of ['guest', 'external', 'outbound', 'public']) {
    const route = resolveLaneRoute(lane);
    assert.equal(route.primary, 'elevenlabs');
    assert.equal(route.fallback, 'gemini-live');
    assert.deepEqual(route.chain, ['elevenlabs', 'gemini-live']);
  }
  assert.equal(normalizeLane('private'), 'owner');
  assert.equal(normalizeLane('public'), 'guest');
});

test('parseLaneRouting accepts compact string, JSON string, and object overrides and rejects bad configs', () => {
  const compact = parseLaneRouting('owner=realtime>gemini-live,outbound=gemini-live>elevenlabs');
  assert.equal(compact.owner.primary, 'realtime');
  assert.equal(compact.owner.fallback, 'gemini-live');
  assert.equal(compact.outbound.primary, 'gemini-live');
  assert.equal(compact.outbound.fallback, 'elevenlabs');
  assert.equal(compact.guest.primary, DEFAULT_LANE_ROUTING.guest.primary);

  const json = parseLaneRouting(JSON.stringify({
    owner: { primary: 'gemini-live', fallback: 'realtime' },
    external: ['elevenlabs', 'gemini-live'],
  }));
  assert.equal(json.owner.fallback, 'realtime');
  assert.equal(json.external.primary, 'elevenlabs');
  assert.equal(json.external.fallback, 'gemini-live');

  assert.throws(() => parseLaneRouting('owner=gemini-live>gemini-live'), /same provider/);
  assert.throws(() => parseLaneRouting('owner=unknown>elevenlabs'), /Invalid provider/);
  assert.throws(() => parseLaneRouting('vip=elevenlabs>gemini-live'), /Unknown lane/);
  assert.throws(() => parseLaneRouting('{bad-json'), /malformed/);
});

test('connectWithFailover succeeds on primary and emits structured telemetry', async () => {
  const telemetryEvents = [];
  const result = await connectWithFailover({
    lane: 'owner',
    connectors: {
      'gemini-live': async ({ provider, lane }) => ({ connected: true, provider, lane }),
      elevenlabs: async () => { throw new Error('should not be called'); },
    },
    onTelemetry: ev => telemetryEvents.push(ev),
  });

  assert.equal(result.provider, 'gemini-live');
  assert.equal(result.usedFallback, false);
  assert.equal(result.fallbackReason, null);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.session.connected, true);
  assert.equal(telemetryEvents.length, 1);
  assert.equal(telemetryEvents[0].type, 'provider_route');
  assert.equal(telemetryEvents[0].providerUsed, 'gemini-live');
});

test('connectWithFailover fails over cleanly from primary to fallback with reason and telemetry', async () => {
  const telemetryEvents = [];
  const ownerResult = await connectWithFailover({
    lane: 'owner',
    connectors: {
      'gemini-live': async () => { throw new Error('gemini quota exceeded'); },
      elevenlabs: async ({ provider }) => ({ connected: true, provider }),
    },
    onTelemetry: ev => telemetryEvents.push(ev),
  });

  assert.equal(ownerResult.provider, 'elevenlabs');
  assert.equal(ownerResult.usedFallback, true);
  assert.equal(ownerResult.fallbackReason, 'gemini quota exceeded');
  assert.equal(ownerResult.attempts.length, 2);
  assert.equal(ownerResult.attempts[0].ok, false);
  assert.equal(ownerResult.attempts[1].ok, true);
  assert.equal(telemetryEvents[0].usedFallback, true);

  const outboundResult = await connectWithFailover({
    lane: 'outbound',
    connectors: {
      elevenlabs: async () => { throw new Error('elevenlabs timeout'); },
      'gemini-live': async ({ provider }) => ({ connected: true, provider }),
    },
  });
  assert.equal(outboundResult.provider, 'gemini-live');
  assert.equal(outboundResult.usedFallback, true);
  assert.equal(outboundResult.fallbackReason, 'elevenlabs timeout');
});

test('connectWithFailover throws with telemetry when both primary and fallback fail', async () => {
  const telemetryEvents = [];
  await assert.rejects(
    () => connectWithFailover({
      lane: 'external',
      connectors: {
        elevenlabs: async () => { throw new Error('el down'); },
        'gemini-live': async () => { throw new Error('gemini down'); },
      },
      onTelemetry: ev => telemetryEvents.push(ev),
    }),
    err => {
      assert.match(err.message, /All providers failed for lane "external"/);
      assert.equal(err.telemetry.type, 'provider_route_failed');
      assert.equal(err.telemetry.attempts.length, 2);
      return true;
    }
  );
  assert.equal(telemetryEvents.length, 1);
  assert.equal(telemetryEvents[0].type, 'provider_route_failed');
});

test('readConfig loads VOICE_PROVIDER=auto with LANE_ROUTING and Gemini + ElevenLabs credentials', async () => {
  const cfg = await readConfig({
    TELEPHONY_PROVIDER: 'plivo',
    TELEPHONY_AUTH_TOKEN: 'plivo-secret',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'auto',
    GEMINI_API_KEY: 'gem-key',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    LANE_ROUTING: 'owner=gemini-live>elevenlabs,outbound=elevenlabs>gemini-live',
  });
  assert.equal(cfg.voice, 'auto');
  assert.equal(cfg.laneRouting.owner.primary, 'gemini-live');
  assert.equal(cfg.laneRouting.owner.fallback, 'elevenlabs');
  assert.equal(cfg.laneRouting.outbound.primary, 'elevenlabs');
  assert.equal(cfg.laneRouting.outbound.fallback, 'gemini-live');
});
