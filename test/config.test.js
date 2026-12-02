import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig } from '../src/config.js';

const baseEnv = {
  TELEPHONY_PROVIDER: 'twilio',
  TELEPHONY_AUTH_TOKEN: 'secret-token',
  PUBLIC_BASE_URL: 'https://bridge.example.com',
  OWNER_PHONE_NUMBERS: '+15550100100',
  VOICE_PROVIDER: 'elevenlabs',
  VOICE_API_KEY: 'voice-key',
  VOICE_AGENT_ID: 'agent-owner',
  VOICE_GUEST_AGENT_ID: 'agent-guest',
};

test('readConfig accepts valid elevenlabs and realtime configs', async () => {
  const eleven = await readConfig(baseEnv);
  assert.equal(eleven.carrier, 'twilio');
  assert.equal(eleven.voice, 'elevenlabs');
  assert.equal(eleven.owners.has('+15550100100'), true);

  const rt = await readConfig({
    TELEPHONY_PROVIDER: 'plivo',
    TELEPHONY_AUTH_TOKEN: 'secret-token',
    PUBLIC_BASE_URL: 'https://bridge.example.com/',
    OWNER_PHONE_NUMBERS: '+15550100100,+15550100200',
    VOICE_PROVIDER: 'realtime',
    LLM_PROVIDER: 'openai',
    LLM_API_KEY: 'llm-key',
  });
  assert.equal(rt.carrier, 'plivo');
  assert.equal(rt.origin, 'https://bridge.example.com');
  assert.equal(rt.owners.size, 2);
  assert.equal(rt.model, 'gpt-realtime');
});

test('readConfig rejects invalid origin, same agents, and bad owner numbers', async () => {
  await assert.rejects(() => readConfig({ ...baseEnv, PUBLIC_BASE_URL: 'http://bridge.example.com' }), /HTTPS/);
  await assert.rejects(() => readConfig({ ...baseEnv, VOICE_GUEST_AGENT_ID: 'agent-owner' }), /separate/);
  await assert.rejects(() => readConfig({ ...baseEnv, OWNER_PHONE_NUMBERS: '5550100' }), /E\.164/);
});

test('readConfig loads and validates PUBLIC_FAQ_FILE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-faq-'));
  try {
    const faqPath = join(dir, 'faq.json');
    await writeFile(faqPath, JSON.stringify({ hours: 'Monday to Friday, 9 to 5.' }));
    const cfg = await readConfig({ ...baseEnv, PUBLIC_FAQ_FILE: faqPath });
    assert.equal(cfg.faq.hours, 'Monday to Friday, 9 to 5.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
