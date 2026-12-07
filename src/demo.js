import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { readConfig } from './config.js';
import { createContactDirectory } from './contacts.js';
import { createBridgeServer } from './server.js';
import { signature } from './telephony.js';
import { summarizeTimings } from './timings.js';
import { canUpgrade, connect, upgrade } from './websocket.js';

const DEMO_SECRET = 'demo-signing-secret';
const DEMO_AUDIO = Buffer.from('demo-mulaw-frame-0001').toString('base64');

function startMockVoiceAi() {
  const scenarios = [];
  const server = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) {
      socket.destroy();
      return;
    }
    const peer = upgrade(req, socket, head);
    const nextScenario = scenarios.shift();
    const record = { exposedTools: [], toolResults: [] };

    peer.on('message', msg => {
      if (msg.type === 'session.update') {
        record.exposedTools = (msg.session?.tools || []).map(tool => tool.name);
        if (!nextScenario) return;
        peer.send({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: nextScenario.callerText,
        });
        for (const call of nextScenario.toolCalls) {
          peer.send({
            type: 'response.function_call_arguments.done',
            call_id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.args),
          });
        }
        return;
      }

      if (msg.type === 'conversation.item.create' && msg.item?.type === 'function_call_output') {
        record.toolResults.push({
          callId: msg.item.call_id,
          output: JSON.parse(msg.item.output),
        });
        if (nextScenario && record.toolResults.length === nextScenario.toolCalls.length) {
          peer.send({ type: 'response.audio.delta', delta: DEMO_AUDIO });
          peer.send({ type: 'response.audio_transcript.done', transcript: nextScenario.assistantText });
          nextScenario.done(record);
        }
      }
    });
  });

  return { server, queueScenario: scenario => scenarios.push(scenario) };
}

async function runCall({ port, voiceMock, dataDir, from, callSid, streamSid, scenario }) {
  const origin = 'https://bridge.example.com';
  const webhookPath = '/webhook';
  const fields = {
    CallSid: callSid,
    From: from,
    To: '+15550100999',
    Direction: 'inbound',
  };
  const sig = signature('twilio', DEMO_SECRET, origin + webhookPath, fields);
  const body = new URLSearchParams(fields).toString();

  const webhookRes = await fetch(`http://127.0.0.1:${port}${webhookPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': sig,
    },
    body,
  });

  if (webhookRes.status !== 200) {
    throw new Error(`Webhook failed with status ${webhookRes.status}`);
  }
  const xml = await webhookRes.text();
  const match = /url="([^"]+)"/.exec(xml);
  if (!match) throw new Error(`Missing stream URL in TwiML: ${xml}`);

  const streamUrl = new URL(match[1]);
  const streamPath = streamUrl.pathname;
  const streamSig = signature('twilio', DEMO_SECRET, origin + streamPath, {});

  const voiceDone = new Promise(resolve => {
    voiceMock.queueScenario({ ...scenario, done: resolve });
  });

  const peer = await connect(`ws://127.0.0.1:${port}${streamPath}`, {
    headers: { 'x-twilio-signature': streamSig },
  });

  const audioReceived = new Promise(resolve => {
    peer.on('message', msg => {
      if (msg.event === 'mark' && msg.mark?.name) {
        peer.send({ event: 'mark', streamSid, mark: { name: msg.mark.name } });
      }
      if (msg.event === 'media' && msg.media?.payload) resolve(msg.media.payload);
    });
  });

  peer.send({
    event: 'start',
    start: {
      streamSid,
      callSid,
      mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
    },
  });
  peer.send({ event: 'media', media: { payload: DEMO_AUDIO } });

  const [voiceRecord] = await Promise.all([voiceDone, audioReceived]);
  peer.send({ event: 'stop' });
  await new Promise(resolve => peer.once('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 50));

  return { xml, voiceRecord, dataDir };
}

function ownerScenario() {
  return {
    callerText: 'Add a task to review the Q3 numbers, and queue a staging log audit.',
    assistantText: 'Added your task and queued the staging log audit.',
    toolCalls: [
      { id: 'tc-owner-1', name: 'add_task', args: { text: 'Review Q3 numbers' } },
      { id: 'tc-owner-2', name: 'dispatch_job', args: { request: 'Audit staging logs and summarize errors' } },
    ],
  };
}

function guestScenario() {
  return {
    callerText: 'What services do you offer? Also add a task for the owner and take a message.',
    assistantText: 'I shared our public services and saved your message.',
    toolCalls: [
      { id: 'tc-guest-1', name: 'public_faq', args: { topic: 'services' } },
      { id: 'tc-guest-2', name: 'add_task', args: { text: 'Attempt private task from guest lane' } },
      { id: 'tc-guest-3', name: 'take_message', args: { message: 'Please call me back tomorrow morning.' } },
    ],
  };
}

async function main() {
  const once = process.argv.includes('--once') || !process.stdin.isTTY;
  const dataDir = await mkdtemp(join(tmpdir(), 'oss-voice-bridge-demo-'));
  const summaries = [];

  const voiceMock = startMockVoiceAi();
  await new Promise(resolve => voiceMock.server.listen(0, '127.0.0.1', resolve));
  const voicePort = voiceMock.server.address().port;

  const config = await readConfig({
    HOST: '127.0.0.1',
    PORT: '8080',
    PUBLIC_BASE_URL: 'https://bridge.example.com',
    TELEPHONY_PROVIDER: 'twilio',
    TELEPHONY_AUTH_TOKEN: DEMO_SECRET,
    OWNER_PHONE_NUMBERS: '+15550100100',
    VOICE_PROVIDER: 'realtime',
    LLM_PROVIDER: 'openai',
    LLM_API_KEY: 'demo-key',
    DATA_DIR: dataDir,
  });
  config.voiceUrl = `ws://127.0.0.1:${voicePort}`;
  config.contacts = createContactDirectory([
    { name: 'Alex Rivera', phone: '+15550100200', company: 'Northwind Studio', role: 'Producer' },
  ]);

  const bridge = createBridgeServer(config, {
    onSummary: info => summaries.push(info),
  });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;

  const runOwner = async () => {
    console.log('\n--- Simulating Owner Call (+15550100100) ---');
    const result = await runCall({
      port,
      voiceMock,
      dataDir,
      from: '+15550100100',
      callSid: 'CA_DEMO_OWNER_001',
      streamSid: 'MZ_DEMO_OWNER_001',
      scenario: ownerScenario(),
    });
    console.log('Webhook verified: yes (200 TwiML)');
    console.log('Exposed tools:', result.voiceRecord.exposedTools.join(', '));
    for (const item of result.voiceRecord.toolResults) {
      console.log(`Tool ${item.callId}:`, JSON.stringify(item.output));
    }
  };

  const runGuest = async () => {
    console.log('\n--- Simulating Guest Call (+15550100200) ---');
    const result = await runCall({
      port,
      voiceMock,
      dataDir,
      from: '+15550100200',
      callSid: 'CA_DEMO_GUEST_001',
      streamSid: 'MZ_DEMO_GUEST_001',
      scenario: guestScenario(),
    });
    console.log('Webhook verified: yes (200 TwiML)');
    console.log('Exposed tools:', result.voiceRecord.exposedTools.join(', '));
    for (const item of result.voiceRecord.toolResults) {
      console.log(`Tool ${item.callId}:`, JSON.stringify(item.output));
    }
  };

  try {
    if (once) {
      await runOwner();
      await runGuest();
    } else {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        while (true) {
          console.log('\nVoice Agent Bridge Demo');
          console.log('1) Simulate Owner call (+15550100100)');
          console.log('2) Simulate Guest call (+15550100200)');
          console.log('3) Run both calls');
          console.log('q) Quit');
          const choice = (await rl.question('Select an option: ')).trim().toLowerCase();
          if (choice === '1') await runOwner();
          else if (choice === '2') await runGuest();
          else if (choice === '3') {
            await runOwner();
            await runGuest();
          } else if (choice === 'q') break;
        }
      } finally {
        rl.close();
      }
    }

    if (summaries.length) {
      console.log('\n--- Post-Call Summaries ---');
      for (const item of summaries) {
        const file = join(dataDir, `${item.lane}-summaries`, `${item.summaryId}.json`);
        const content = JSON.parse(await readFile(file, 'utf8'));
        const who = content.contact ? ` (${content.contact.name}, ${content.contact.company})` : '';
        console.log(`${item.callId} [${item.lane}]${who}: ${content.summary} (actions: ${content.actions.length})`);
      }
      const timingSummary = await summarizeTimings(dataDir);
      console.log('\n--- Turn Latency Summary (ms) ---');
      for (const [lane, stats] of Object.entries(timingSummary)) {
        if (stats.first_answer_played.samples) {
          console.log(`${lane}: samples=${stats.first_answer_played.samples}, median=${stats.first_answer_played.median_ms}ms, p95=${stats.first_answer_played.p95_ms}ms`);
        }
      }
    }
  } finally {
    await new Promise(resolve => bridge.close(resolve));
    await new Promise(resolve => voiceMock.server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
}

await main();
