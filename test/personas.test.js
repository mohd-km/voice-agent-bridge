import assert from 'node:assert/strict';
import test from 'node:test';
import { readConfig } from '../src/config.js';
import { createPersonaRegistry, STOCK_PERSONAS } from '../src/personas.js';

test('stock registry exposes 3 stock personas requiring zero voice clone', () => {
  const registry = createPersonaRegistry();
  const list = registry.list();
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map(item => item.id).sort(),
    ['calm-receptionist', 'direct-coordinator', 'executive-assistant']
  );
  for (const persona of list) {
    assert.equal(persona.requiresVoiceClone, false);
    assert.ok(persona.voices['gemini-live']);
    assert.ok(persona.voices.elevenlabs);
    assert.ok(persona.voices.realtime);
    assert.ok(persona.tone.length > 0);
  }
});

test('persona registry resolves lane defaults and provider-specific stock voices', () => {
  const registry = createPersonaRegistry();

  const owner = registry.resolve({ lane: 'owner', provider: 'gemini-live' });
  assert.equal(owner.id, 'executive-assistant');
  assert.equal(owner.voiceId, STOCK_PERSONAS['executive-assistant'].voices['gemini-live']);
  assert.equal(owner.isCustomVoice, false);

  const guest = registry.resolve({ lane: 'guest', provider: 'elevenlabs' });
  assert.equal(guest.id, 'calm-receptionist');
  assert.equal(guest.voiceId, STOCK_PERSONAS['calm-receptionist'].voices.elevenlabs);

  const outbound = registry.resolve({ lane: 'outbound', provider: 'elevenlabs' });
  assert.equal(outbound.id, 'direct-coordinator');
  assert.equal(outbound.voiceId, STOCK_PERSONAS['direct-coordinator'].voices.elevenlabs);
});

test('persona registry supports custom voice overrides, tone overrides, and lane reassignment', () => {
  const registry = createPersonaRegistry({
    laneDefaults: { owner: 'direct-coordinator' },
    personaOverrides: {
      'direct-coordinator': { tone: 'ultra-brief, calm', voices: { 'gemini-live': 'Puck' } },
    },
    customVoiceId: 'custom-voice-99',
  });

  const resolved = registry.resolve({ lane: 'owner', provider: 'gemini-live' });
  assert.equal(resolved.id, 'direct-coordinator');
  assert.equal(resolved.tone, 'ultra-brief, calm');
  assert.equal(resolved.stockVoiceId, 'Puck');
  assert.equal(resolved.voiceId, 'custom-voice-99');
  assert.equal(resolved.isCustomVoice, true);

  const perCallOverride = registry.resolve({
    lane: 'guest',
    personaId: 'calm-receptionist',
    provider: 'elevenlabs',
    customVoiceId: 'call-specific-voice',
  });
  assert.equal(perCallOverride.voiceId, 'call-specific-voice');
  assert.equal(perCallOverride.isCustomVoice, true);

  assert.throws(
    () => createPersonaRegistry({ laneDefaults: { owner: 'nonexistent-persona' } }),
    /Unknown persona/
  );
});

test('readConfig wires OWNER_PERSONA, GUEST_PERSONA, OUTBOUND_PERSONA, and CUSTOM_VOICE_ID', async () => {
  const cfg = await readConfig({
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'tok',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'gemini-live',
    GEMINI_API_KEY: 'gem-key',
    OWNER_PERSONA: 'executive-assistant',
    GUEST_PERSONA: 'calm-receptionist',
    OUTBOUND_PERSONA: 'direct-coordinator',
    CUSTOM_VOICE_ID: 'my-optional-voice-1',
  });

  const owner = cfg.personas.resolve({ lane: 'owner', provider: 'gemini-live' });
  assert.equal(owner.id, 'executive-assistant');
  assert.equal(owner.voiceId, 'my-optional-voice-1');
  assert.equal(owner.isCustomVoice, true);
});

test('supports user-defined persona IDs without changing voice or lane defaults', () => {
  const registry = createPersonaRegistry({
    customPersonas: { scheduler: { base: 'calm-receptionist', label: 'Scheduler', promptStyle: 'Ask for availability.' } },
    laneDefaults: { guest: 'scheduler' },
  });
  const result = registry.resolve({ lane: 'guest' });
  assert.equal(result.label, 'Scheduler');
  assert.equal(result.promptStyle, 'Ask for availability.');
  assert.equal(registry.resolve({ lane: 'owner' }).id, 'executive-assistant');
});
