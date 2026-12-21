import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { readConfig } from '../src/config.js';
import { createBridgeServer } from '../src/server.js';
import { signature } from '../src/telephony.js';
import { summarizeTimings } from '../src/timings.js';
import { canUpgrade, connect, upgrade } from '../src/websocket.js';

const AUDIO = Buffer.from('test-mulaw-audio').toString('base64');

test('bridge server handles /health, rejects bad signatures, and bridges Twilio + ElevenLabs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-bridge-e2e-'));
  const summaries = [];
  const summaryReady = Promise.withResolvers();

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

  const bridge = createBridgeServer(config, { onSummary: info => {
    summaries.push(info);
    summaryReady.resolve();
  } });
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

    const closed = once(client, 'close');
    client.send({ event: 'stop' });
    await closed;
    await Promise.race([summaryReady.promise, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error('Call summary was not written')), 5000);
      timeout.unref();
    })]);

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

test('bridge server records Plivo turn-latency checkpoints, clear acks, and guest contact metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-bridge-plivo-'));
  const contactsFile = join(dir, 'contacts.json');
  await writeFile(contactsFile, JSON.stringify([
    { name: 'Alex Rivera', phone: '+15550100200', company: 'Northwind Studio', role: 'Producer' },
  ]));
  const summaries = [];
  const summaryReady = Promise.withResolvers();

  const mockVoice = createHttpServer((_req, res) => res.writeHead(404).end());
  mockVoice.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return socket.destroy();
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      if (msg.type === 'conversation_initiation_client_data') {
        peer.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Please leave a message.' } });
        peer.send({
          type: 'client_tool_call',
          client_tool_call: {
            tool_call_id: 'el-guest-1',
            tool_name: 'take_message',
            parameters: { message: 'Call back about the schedule.' },
          },
        });
      } else if (msg.type === 'client_tool_result') {
        // Guest tool output must never leak private contact metadata back to the guest.
        const parsed = JSON.parse(msg.result);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.callerName, undefined);
        peer.send({ type: 'audio', audio_event: { audio_base_64: AUDIO } });
        peer.send({ type: 'agent_response', agent_response_event: { agent_response: 'Saved your message.' } });
        setTimeout(() => peer.send({ type: 'interruption' }), 30);
      }
    });
  });

  await new Promise(resolve => mockVoice.listen(0, '127.0.0.1', resolve));
  const voicePort = mockVoice.address().port;

  const config = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'plivo',
    TELEPHONY_AUTH_TOKEN: 'plivo-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'elevenlabs',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    CONTACTS_FILE: contactsFile,
    DATA_DIR: dir,
  });
  config.voiceUrl = `ws://127.0.0.1:${voicePort}`;

  const bridge = createBridgeServer(config, { onSummary: info => {
    summaries.push(info);
    summaryReady.resolve();
  } });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  try {
    const fields = { CallUUID: 'PL-100', From: '+15550100200', Direction: 'inbound' };
    const nonce = 'nonce-100';
    const sig = signature('plivo', 'plivo-secret', 'https://bridge.example.com/webhook', fields, nonce);
    const webhook = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-plivo-signature-v3-nonce': nonce,
        'x-plivo-signature-v3': sig,
      },
      body: new URLSearchParams(fields).toString(),
    });
    assert.equal(webhook.status, 200);

    const streamNonce = 'nonce-stream-100';
    const streamSig = signature('plivo', 'plivo-secret', 'https://bridge.example.com/stream/PL-100', {}, streamNonce);
    const client = await connect(`ws://127.0.0.1:${port}/stream/PL-100`, {
      headers: {
        'x-plivo-signature-v3-nonce': streamNonce,
        'x-plivo-signature-v3': streamSig,
      },
    });

    const sawClear = new Promise(resolve => {
      client.on('message', msg => {
        if (msg.event === 'checkpoint' && msg.name) {
          client.send({ event: 'playedStream', streamId: 'ST-100', name: msg.name });
        } else if (msg.event === 'clearAudio') {
          client.send({ event: 'clearedAudio', streamId: 'ST-100' });
          resolve();
        }
      });
    });

    client.send({
      event: 'start',
      start: { streamId: 'ST-100', callId: 'PL-100', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } },
    });
    await sawClear;
    const closed = once(client, 'close');
    client.send({ event: 'stop' });
    await closed;
    await Promise.race([summaryReady.promise, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error('Call summary was not written')), 5000);
      timeout.unref();
    })]);

    assert.equal(summaries.length, 1);
    const summary = JSON.parse(await readFile(join(dir, 'guest-summaries', `${summaries[0].summaryId}.json`), 'utf8'));
    assert.equal(summary.contact.name, 'Alex Rivera');
    assert.equal(summary.contact.company, 'Northwind Studio');
    assert.equal(summary.timings.turns, 1);
    assert.equal(summary.timings.first_answer_ms.length, 1);
    assert.equal(summary.timings.carrier_clear_ack_ms.length, 1);

    const msgId = summary.actions[0].id;
    const inboxItem = JSON.parse(await readFile(join(dir, 'guest-inbox', `${msgId}.json`), 'utf8'));
    assert.equal(inboxItem.callerName, 'Alex Rivera');
    assert.equal(inboxItem.callerCompany, 'Northwind Studio');

    const report = await summarizeTimings(dir);
    assert.equal(report.guest.first_answer_played.samples, 1);
    assert.equal(report.guest.carrier_clear_ack.samples, 1);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => mockVoice.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge server fails over owner lane from Gemini Live to ElevenLabs and persists dual-output summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-bridge-failover-'));
  const summaries = [];

  const mockFallback = createHttpServer((_req, res) => res.writeHead(404).end());
  mockFallback.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return socket.destroy();
    const peer = upgrade(req, socket, head);
    peer.on('message', msg => {
      if (msg.type === 'conversation_initiation_client_data') {
        peer.send({ type: 'user_transcript', user_transcription_event: { user_transcript: 'Add a task to send the invoice.' } });
        peer.send({
          type: 'client_tool_call',
          client_tool_call: {
            tool_call_id: 'el-fo-1',
            tool_name: 'add_task',
            parameters: { text: 'Send the invoice' },
          },
        });
      } else if (msg.type === 'client_tool_result') {
        peer.send({ type: 'audio', audio_event: { audio_base_64: AUDIO } });
        peer.send({ type: 'agent_response', agent_response_event: { agent_response: 'Saved your task to send the invoice.' } });
      }
    });
  });

  await new Promise(resolve => mockFallback.listen(0, '127.0.0.1', resolve));
  const fallbackPort = mockFallback.address().port;

  // Bind and immediately close a server to get an unreachable port for primary gemini-live.
  const deadPrimary = createHttpServer();
  await new Promise(resolve => deadPrimary.listen(0, '127.0.0.1', resolve));
  const deadPort = deadPrimary.address().port;
  await new Promise(resolve => deadPrimary.close(resolve));

  const config = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: 'failover-secret',
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'auto',
    GEMINI_API_KEY: 'gem-key',
    VOICE_API_KEY: 'el-key',
    VOICE_AGENT_ID: 'agent-owner',
    VOICE_GUEST_AGENT_ID: 'agent-guest',
    DATA_DIR: dir,
  });
  config.voiceUrls = {
    'gemini-live': `ws://127.0.0.1:${deadPort}`,
    elevenlabs: `ws://127.0.0.1:${fallbackPort}`,
  };

  const bridge = createBridgeServer(config, { onSummary: info => summaries.push(info), log: () => {} });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  try {
    const fields = { CallSid: 'CA-FO-1', From: '+15550100100', Direction: 'inbound' };
    const sig = signature('twilio', 'failover-secret', 'https://bridge.example.com/webhook', fields);
    const webhook = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig },
      body: new URLSearchParams(fields).toString(),
    });
    assert.equal(webhook.status, 200);

    const streamSig = signature('twilio', 'failover-secret', 'https://bridge.example.com/stream/CA-FO-1', {});
    const client = await connect(`ws://127.0.0.1:${port}/stream/CA-FO-1`, {
      headers: { 'x-twilio-signature': streamSig },
    });

    const gotMedia = new Promise(resolve => {
      client.on('message', msg => {
        if (msg.event === 'media') resolve();
      });
    });

    client.send({
      event: 'start',
      start: { streamSid: 'MZ-FO-1', callSid: 'CA-FO-1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
    });
    await gotMedia;
    client.send({ event: 'stop' });
    await new Promise(resolve => client.once('close', resolve));
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.equal(summaries.length, 1);
    const summary = JSON.parse(await readFile(join(dir, 'owner-summaries', `${summaries[0].summaryId}.json`), 'utf8'));
    assert.equal(summary.providerUsed, 'elevenlabs');
    assert.equal(summary.usedFallback, true);
    assert.ok(summary.fallbackReason);
    assert.equal(summary.persona.id, 'executive-assistant');
    assert.match(summary.spokenBrief, /Send the invoice/);
    assert.match(summary.writtenLog.markdown, /fallback from primary/);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => mockFallback.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
