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

test('bridge server handles /health, rejects bad signatures, and bridges Twilio + ElevenLabs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-bridge-e2e-'));
  const summaries = [];

  const mockVoice = createHttpServer((_req, res) => res.writeHead(404).end());
  mockVoice.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return socket.destroy();
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      if (msg.type === 'conversation_initiation_client_data') {
        peer.send({
          type: 'client_tool_call',
          client_tool_call: {
            tool_call_id: 'el-1',
            tool_name: 'add_task',
            parameters: { text: 'Ship release' },
          },
        });
      } else if (msg.type === 'client_tool_result') {
        peer.send({ type: 'audio', audio_event: { audio_base_64: AUDIO } });
        peer.send({ type: 'interruption' });
      }
    });
  });

  await new Promise(resolve => mockVoice.listen(0, '127.0.0.1', resolve));
  const voicePort = mockVoice.address().port;

  const config = await readConfig({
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
  config.voiceUrl = `ws://127.0.0.1:${voicePort}`;

  const bridge = createBridgeServer(config, { onSummary: info => summaries.push(info) });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const badWebhook = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'invalid' },
      body: 'CallSid=CA99&From=%2B15550100100&Direction=inbound',
    });
    assert.equal(badWebhook.status, 403);

    const fields = { CallSid: 'CA99', From: '+15550100100', Direction: 'inbound' };
    const sig = signature('twilio', 'bridge-secret', 'https://bridge.example.com/webhook', fields);
    const okWebhook = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      body: new URLSearchParams(fields).toString(),
    });
    assert.equal(okWebhook.status, 200);
    const xml = await okWebhook.text();
    assert.match(xml, /wss:\/\/bridge\.example\.com\/stream\/CA99/);

    const streamSig = signature('twilio', 'bridge-secret', 'https://bridge.example.com/stream/CA99', {});
    const client = await connect(`ws://127.0.0.1:${port}/stream/CA99`, {
      headers: { 'x-twilio-signature': streamSig },
    });

    const events = [];
    const gotClear = new Promise(resolve => {
      client.on('message', msg => {
        events.push(msg.event);
        if (msg.event === 'clear') resolve();
      });
    });

    client.send({
      event: 'start',
      start: { streamSid: 'MZ99', callSid: 'CA99', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    });
    client.send({ event: 'media', media: { payload: AUDIO } });
    await gotClear;
    assert.deepEqual(events, ['media', 'clear']);

    client.send({ event: 'stop' });
    await new Promise(resolve => client.once('close', resolve));
    await new Promise(resolve => setTimeout(resolve, 50));

    assert.equal(summaries.length, 1);
    const summary = JSON.parse(await readFile(join(dir, 'owner-summaries', `${summaries[0].summaryId}.json`), 'utf8'));
    assert.equal(summary.actions[0].tool, 'add_task');
    assert.equal(summary.actions[0].outcome, 'saved');
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => mockVoice.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
