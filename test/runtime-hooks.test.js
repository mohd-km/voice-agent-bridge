import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig } from '../src/config.js';
import { createBridgeServer } from '../src/server.js';
import { signature } from '../src/telephony.js';
import { canUpgrade, connect, upgrade } from '../src/websocket.js';

const AUDIO = Buffer.from('test-mulaw-audio').toString('base64');

async function getDeadPort() {
  const dead = createHttpServer();
  await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
  const port = dead.address().port;
  await new Promise(resolve => dead.close(resolve));
  return port;
}

test('server /desk/tools fails closed when unconfigured and authorizes rotated bearer tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-desk-auth-'));
  const unconfigured = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'bridge-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'elevenlabs',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    DATA_DIR: dir,
  });
  const s1 = createBridgeServer(unconfigured);
  await new Promise(resolve => s1.listen(0, '127.0.0.1', resolve));
  const p1 = s1.address().port;

  try {
    const h = await (await fetch(`http://127.0.0.1:${p1}/health`)).json();
    assert.equal(h.deskAuthConfigured, false);
    assert.equal(h.operatorHooks, true);

    const denied = await fetch(`http://127.0.0.1:${p1}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer anything' },
      body: JSON.stringify({ tool: 'quick_lookup', args: { question: 'hours' } }),
    });
    assert.equal(denied.status, 503);
    assert.equal((await denied.json()).code, 'not_configured');
  } finally {
    await new Promise(resolve => s1.close(resolve));
  }

  const configured = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'bridge-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'elevenlabs',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    EXTERNAL_DESK_TOOL_TOKENS: 'old-tok, new-tok',
    DATA_DIR: dir,
  });
  const steered = [];
  const s2 = createBridgeServer(configured, {
    runControls: {
      steer: async (id, text) => { steered.push([id, text]); return { ok: true }; },
      inspect: async () => ({ steps: [{ name: 'plan', status: 'done' }, { name: 'verify', status: 'running' }] }),
      diff: async () => ({ files: [{ path: 'src/server.js', added: 12, removed: 3 }] }),
    },
    lookupOverrides: { hours: { answer: 'Open nine to five.' } },
  });
  await new Promise(resolve => s2.listen(0, '127.0.0.1', resolve));
  const p2 = s2.address().port;

  try {
    const h = await (await fetch(`http://127.0.0.1:${p2}/health`)).json();
    assert.equal(h.deskAuthConfigured, true);

    const bad = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ tool: 'quick_lookup', args: { question: 'hours' } }),
    });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).code, 'bad_token');

    const steerRes = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer new-tok' },
      body: JSON.stringify({ tool: 'steer_run', args: { runId: 'run-1', instruction: 'check logs' } }),
    });
    assert.equal(steerRes.status, 200);
    assert.equal((await steerRes.json()).ok, true);
    assert.deepEqual(steered, [['run-1', 'check logs']]);

    const xrayRes = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer old-tok' },
      body: JSON.stringify({ tool: 'xray_run', args: { runId: 'run-1' } }),
    });
    assert.equal(xrayRes.status, 200);
    assert.match((await xrayRes.json()).speech, /1 of 2 steps done/);

    const diffRes = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer new-tok' },
      body: JSON.stringify({ tool: 'diff_summary', args: { runId: 'run-1' } }),
    });
    assert.equal(diffRes.status, 200);
    assert.match((await diffRes.json()).speech, /1 files changed, 12 lines added and 3 removed/);

    const lookupRes = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer new-tok' },
      body: JSON.stringify({ tool: 'quick_lookup', args: { question: 'opening hours' } }),
    });
    assert.equal(lookupRes.status, 200);
    assert.equal((await lookupRes.json()).speech, 'Open nine to five.');

    const hangupRes = await fetch(`http://127.0.0.1:${p2}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer new-tok' },
      body: JSON.stringify({ tool: 'hangup', args: { speech: 'Bye now.' } }),
    });
    assert.equal(hangupRes.status, 200);
    const hangupBody = await hangupRes.json();
    assert.ok(hangupBody.twiml.endsWith('<Hangup/></Response>'));
    assert.match(hangupBody.twiml, /Bye now\./);

    const fields = { CallSid: 'CA-HU-1', From: '+15550100100', Direction: 'inbound', OperatorAction: 'hangup', Farewell: 'See you later.' };
    const sig = signature('twilio', 'bridge-secret', 'https://bridge.example.com/webhook', fields);
    const wh = await fetch(`http://127.0.0.1:${p2}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      body: new URLSearchParams(fields).toString(),
    });
    assert.equal(wh.status, 200);
    const xml = await wh.text();
    assert.ok(xml.endsWith('<Hangup/></Response>'));
    assert.match(xml, /See you later\./);
  } finally {
    await new Promise(resolve => s2.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('server wires account waterfall: primary ElevenLabs -> secondary ElevenLabs -> Gemini Live', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-waterfall-'));
  const deadPrimary = await getDeadPort();
  const deadSecondary = await getDeadPort();

  const mockGemini = createHttpServer((_req, res) => res.writeHead(404).end());
  mockGemini.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return socket.destroy();
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      if (msg.setup) {
        peer.send({
          serverContent: {
            modelTurn: { parts: [{ inlineData: { data: AUDIO } }, { text: 'Gemini fallback connected.' }] },
          },
        });
      }
    });
  });
  await new Promise(resolve => mockGemini.listen(0, '127.0.0.1', resolve));
  const geminiPort = mockGemini.address().port;

  const summaries = [];
  const summaryReady = Promise.withResolvers();
  const config = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'wf-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'auto',
    VOICE_API_KEY: 'el-primary-key',
    VOICE_AGENT_ID: 'agent-primary',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    VOICE_API_KEY_SECONDARY: 'el-secondary-key',
    VOICE_AGENT_ID_SECONDARY: 'agent-secondary',
    GEMINI_API_KEY: 'gem-key',
    DATA_DIR: dir,
  });
  config.voiceUrls = {
    'elevenlabs-primary': `ws://127.0.0.1:${deadPrimary}`,
    'elevenlabs-secondary': `ws://127.0.0.1:${deadSecondary}`,
    'gemini-live': `ws://127.0.0.1:${geminiPort}`,
  };

  const bridge = createBridgeServer(config, {
    log: () => {},
    onSummary: info => { summaries.push(info); summaryReady.resolve(); },
  });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health.accountSlots, ['elevenlabs-primary', 'elevenlabs-secondary', 'gemini-live']);

    const fields = { CallSid: 'CA-WF-1', From: '+15550100100', Direction: 'inbound' };
    const sig = signature('twilio', 'wf-secret', 'https://bridge.example.com/webhook', fields);
    assert.equal((await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      body: new URLSearchParams(fields).toString(),
    })).status, 200);

    const streamSig = signature('twilio', 'wf-secret', 'https://bridge.example.com/stream/CA-WF-1', {});
    const client = await connect(`ws://127.0.0.1:${port}/stream/CA-WF-1`, {
      headers: { 'x-twilio-signature': streamSig },
    });
    const gotMedia = new Promise(resolve => {
      client.on('message', msg => { if (msg.event === 'media') resolve(); });
    });
    client.send({
      event: 'start',
      start: { streamSid: 'MZ-WF-1', callSid: 'CA-WF-1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    });
    await gotMedia;
    client.send({ event: 'stop' });
    await summaryReady.promise;

    const summary = JSON.parse(await readFile(join(dir, 'owner-summaries', `${summaries[0].summaryId}.json`), 'utf8'));
    assert.equal(summary.providerUsed, 'gemini-live');
    assert.equal(summary.usedFallback, true);
    assert.ok(summary.fallbackReason);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => mockGemini.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('server wires pre-LLM shortcuts, 2800ms hangup floor, and 5s task whispers in call flow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-operator-'));
  let whisperTick = null;
  let whisperDelay = null;
  const whisperEvents = [];
  const shortcutEvents = [];
  const hangupEvents = [];
  const sleepCalls = [];
  let clock = 1000;

  const mockVoice = createHttpServer((_req, res) => res.writeHead(404).end());
  mockVoice.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return socket.destroy();
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      if (msg.type === 'conversation_initiation_client_data') {
        peer.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'how much does it cost' } });
        peer.send({ type: 'audio', audio_event: { audio_base_64: AUDIO } });
        peer.send({ type: 'agent_response', agent_response_event: { agent_response: 'Ready to help.' } });
      }
    });
  });
  await new Promise(resolve => mockVoice.listen(0, '127.0.0.1', resolve));
  const voicePort = mockVoice.address().port;

  const summaryReady = Promise.withResolvers();
  const config = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'op-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'elevenlabs',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    EXTERNAL_DESK_TOOL_TOKENS: 'desk-tok',
    DATA_DIR: dir,
  });
  config.voiceUrl = `ws://127.0.0.1:${voicePort}`;

  const bridge = createBridgeServer(config, {
    log: () => {},
    operator: {
      now: () => clock,
      sleep: async ms => { sleepCalls.push(ms); clock += ms; },
      setTimer: (fn, ms) => { whisperTick = fn; whisperDelay = ms; return 42; },
      clearTimer: () => { whisperTick = null; },
    },
    onShortcut: ev => shortcutEvents.push(ev),
    onWhisper: ev => whisperEvents.push(ev),
    onHangup: ev => hangupEvents.push(ev),
    onSummary: () => summaryReady.resolve(),
  });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  try {
    const fields = { CallSid: 'CA-OP-1', From: '+15550100100', Direction: 'inbound' };
    const sig = signature('twilio', 'op-secret', 'https://bridge.example.com/webhook', fields);
    assert.equal((await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      body: new URLSearchParams(fields).toString(),
    })).status, 200);

    const streamSig = signature('twilio', 'op-secret', 'https://bridge.example.com/stream/CA-OP-1', {});
    const client = await connect(`ws://127.0.0.1:${port}/stream/CA-OP-1`, {
      headers: { 'x-twilio-signature': streamSig },
    });
    const gotMark = new Promise(resolve => {
      client.on('message', msg => { if (msg.event === 'mark') resolve(msg.mark.name); });
    });
    client.send({
      event: 'start',
      start: { streamSid: 'MZ-OP-1', callSid: 'CA-OP-1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    });
    const markName = await gotMark;
    assert.equal(whisperDelay, 5000);
    assert.equal(typeof whisperTick, 'function');

    // Queue a whisper via /desk/tools while playback is busy.
    const wRes = await fetch(`http://127.0.0.1:${port}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer desk-tok' },
      body: JSON.stringify({ tool: 'whisper', callId: 'CA-OP-1', args: { text: 'Build finished.' } }),
    });
    assert.equal(wRes.status, 200);
    assert.equal((await wRes.json()).queued, true);
    assert.equal(whisperTick(), false);

    // Ack playback so whisper speaks.
    client.send({ event: 'mark', mark: { name: markName } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(whisperTick(), true);
    assert.deepEqual(whisperEvents, [{ callId: 'CA-OP-1', text: 'Build finished.' }]);
    assert.equal(shortcutEvents.length, 1);
    assert.equal(shortcutEvents[0].kind, 'lookup');
    assert.equal(shortcutEvents[0].topic, 'pricing');

    // Request hangup via /desk/tools and verify the 2800 ms floor + trailing <Hangup/>.
    const huRes = await fetch(`http://127.0.0.1:${port}/desk/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer desk-tok' },
      body: JSON.stringify({ tool: 'hangup', callId: 'CA-OP-1', args: { speech: 'Goodbye friend.', wait: true } }),
    });
    assert.equal(huRes.status, 200);
    assert.deepEqual(sleepCalls, [2800]);
    assert.equal(hangupEvents.length, 1);
    assert.ok(hangupEvents[0].twiml.endsWith('<Hangup/></Response>'));
    await summaryReady.promise;
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => mockVoice.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
