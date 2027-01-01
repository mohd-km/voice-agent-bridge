import { createServer as createHttpServer } from 'node:http';
import { buildAccountPlan, createDeskToolAuth, runAccountWaterfall } from './account-waterfall.js';
import {
  buildHangupTwiml, createHangupController, createQuickLookup, createRunControls,
  createShortcuts, createTaskWhispers, DEFAULT_HANGUP_FLOOR_MS,
} from './phone-operator.js';
import {
  answerXml, clearAudio, identify, isAudio, isClearAck, outputAudio,
  playbackAckName, playbackMark, streamStart, verifySignature,
} from './telephony.js';
import { appendTimingEvent, createTimingTracker } from './timings.js';
import { createCall, createStore } from './tools.js';
import { openVoiceSession } from './voice.js';
import { canUpgrade, upgrade } from './websocket.js';

const BODY_LIMIT = 64 * 1024;
const PENDING_TTL_MS = 60_000;

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readFormBody(req) {
  const raw = await readRawBody(req);
  return Object.fromEntries(new URLSearchParams(raw));
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function rejectUpgrade(socket, status, text) {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

export function createBridgeServer(
  config,
  {
    store = createStore(config.dataDir),
    log = console.error,
    onSummary,
    runControls: runControlBackends = {},
    lookupOverrides = {},
    operator: operatorOptions = {},
    onShortcut,
    onWhisper,
    onHangup,
  } = {}
) {
  const calls = new Map();
  const accountPlan = buildAccountPlan({
    VOICE_API_KEY: config.voiceKey || '',
    VOICE_AGENT_ID: config.ownerAgent || '',
    VOICE_API_KEY_SECONDARY: config.voiceKeySecondary || '',
    VOICE_AGENT_ID_SECONDARY: config.ownerAgentSecondary || '',
    GEMINI_API_KEY: config.geminiKey || '',
  });
  const deskAuth = createDeskToolAuth({
    EXTERNAL_DESK_TOOL_TOKENS: config.externalDeskToolTokens || '',
  });
  const runControls = createRunControls(runControlBackends);
  const quickLookup = createQuickLookup(lookupOverrides);
  const nowFn = operatorOptions.now ?? Date.now;

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url || '/', config.origin);
    if (req.method === 'GET' && url.pathname === '/health') {
      writeJson(res, 200, {
        ok: true,
        carrier: config.carrier,
        voice: config.voice,
        laneRouting: config.laneRouting,
        personas: config.personas ? config.personas.list().map(item => item.id) : [],
        accountSlots: accountPlan.eligible.map(slot => slot.id),
        deskAuthConfigured: deskAuth.configured,
        operatorHooks: true,
        activeCalls: calls.size,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/tools') {
      const auth = deskAuth.check(req.headers);
      if (!auth.ok) {
        writeJson(res, auth.code === 'not_configured' ? 503 : 401, { ok: false, code: auth.code });
        return;
      }

      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (err) {
        writeJson(res, err.status || 400, { ok: false, code: 'invalid_json' });
        return;
      }

      const tool = typeof payload?.tool === 'string' ? payload.tool.trim() : '';
      const args = payload?.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args : {};
      const callId = typeof payload?.callId === 'string' ? payload.callId.trim() : '';

      if (tool === 'steer_run') {
        const result = await runControls.steer_run(args);
        writeJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (tool === 'xray_run') {
        const result = await runControls.xray_run(args);
        writeJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (tool === 'diff_summary') {
        const result = await runControls.diff_summary(args);
        writeJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (tool === 'quick_lookup') {
        const result = quickLookup.lookup(args.question ?? args.query ?? '');
        writeJson(res, result.ok ? 200 : 404, result);
        return;
      }
      if (tool === 'whisper') {
        const entry = callId ? calls.get(callId) : null;
        if (!entry?.whispers) {
          writeJson(res, 404, { ok: false, code: 'call_not_found' });
          return;
        }
        const queued = entry.whispers.add(args.text);
        writeJson(res, 200, { ok: true, queued, pending: entry.whispers.pending });
        return;
      }
      if (tool === 'hangup') {
        const speech = typeof args.speech === 'string' ? args.speech : 'Goodbye.';
        const twiml = buildHangupTwiml(speech);
        const entry = callId ? calls.get(callId) : null;
        if (entry?.requestHangup) {
          const pending = entry.requestHangup({
            speech,
            audioStartedAt: args.audioStartedAt,
            audioDurationMs: args.audioDurationMs,
          });
          if (args.wait === true) await pending;
        }
        writeJson(res, 200, { ok: true, twiml, callFound: Boolean(entry?.requestHangup) });
        return;
      }

      writeJson(res, 400, { ok: false, code: 'unknown_tool' });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/webhook') {
      let fields;
      try {
        fields = await readFormBody(req);
      } catch (err) {
        writeJson(res, err.status || 400, { error: 'invalid_body' });
        return;
      }

      if (!verifySignature(config.carrier, config.secret, config.origin + req.url, req.headers, fields)) {
        writeJson(res, 403, { error: 'invalid_signature' });
        return;
      }

      if (fields.OperatorAction === 'hangup') {
        res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        res.end(buildHangupTwiml(fields.Farewell || 'Goodbye.'));
        return;
      }

      const identified = identify(config.carrier, fields, config.owners);
      if (!identified) {
        writeJson(res, 400, { error: 'invalid_call' });
        return;
      }
      const contact = identified.caller ? config.contacts?.lookup(identified.caller) ?? null : null;
      const call = contact ? Object.freeze({ ...identified, contact }) : identified;

      const existing = calls.get(call.id);
      if (existing?.timer) clearTimeout(existing.timer);
      const timer = setTimeout(() => calls.delete(call.id), PENDING_TTL_MS);
      timer.unref();
      calls.set(call.id, { call, active: false, timer });

      const streamUrl = `${config.origin.replace(/^https:/, 'wss:')}/stream/${encodeURIComponent(call.id)}`;
      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
      res.end(answerXml(config.carrier, streamUrl));
      return;
    }

    writeJson(res, 404, { error: 'not_found' });
  });

  server.on('upgrade', (req, socket, head) => {
    if (!canUpgrade(req)) return rejectUpgrade(socket, 400, 'Bad Request');

    const url = new URL(req.url || '/', config.origin);
    const match = /^\/stream\/([^/]+)$/.exec(url.pathname);
    if (!match) return rejectUpgrade(socket, 404, 'Not Found');

    if (!verifySignature(config.carrier, config.secret, config.origin + req.url, req.headers, {}, true)) {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }

    const callId = decodeURIComponent(match[1]);
    const entry = calls.get(callId);
    if (!entry || entry.active) return rejectUpgrade(socket, 404, 'Not Found');

    entry.active = true;
    if (entry.timer) clearTimeout(entry.timer);

    const peer = upgrade(req, socket, head);
    const session = createCall(entry.call, store, config.faq, msg => log(`[${callId}] ${msg}`));
    const timingWrites = [];
    const tracker = createTimingTracker({
      lane: entry.call.lane,
      callId,
      onEvent: event => {
        timingWrites.push(
          appendTimingEvent(config.dataDir, event).catch(err => log(`[${callId}] timing log failed: ${err.message}`))
        );
      },
    });
    let streamId = null;
    let upstream = null;
    let finishing = false;
    let lastAssistantSpoken = '';
    let brainBusy = false;
    let playbackBusy = false;
    let lastAudioAt = null;
    let lastHangupSpeech = 'Goodbye.';

    const closeAll = reason => {
      if (finishing) return;
      finishing = true;
      whispers.stop();
      calls.delete(callId);
      if (upstream) upstream.close();
      peer.close(1000);
      const timings = tracker.finish();
      Promise.allSettled(timingWrites)
        .then(() => session.finish(reason, timings.turns || timings.carrier_clear_ack_ms.length ? timings : null))
        .then(summaryId => {
          if (onSummary) onSummary({ callId, lane: entry.call.lane, summaryId });
        }).catch(err => log(`[${callId}] summary failed: ${err.message}`));
    };

    const shortcuts = createShortcuts({
      quickLookup,
      lastSpoken: () => lastAssistantSpoken,
    });
    const whispers = createTaskWhispers({
      speak: text => {
        lastAssistantSpoken = text;
        session.note('assistant', text);
        if (onWhisper) onWhisper({ callId, text });
      },
      isBrainBusy: () => brainBusy,
      isPlaybackBusy: () => playbackBusy,
      intervalMs: operatorOptions.whisperIntervalMs ?? 5000,
      setTimer: operatorOptions.setTimer,
      clearTimer: operatorOptions.clearTimer,
    });
    const hangupController = createHangupController({
      teardown: async () => {
        if (onHangup) {
          await onHangup({ callId, twiml: buildHangupTwiml(lastHangupSpeech) });
        }
        closeAll('shortcut_hangup');
      },
      floorMs: operatorOptions.hangupFloorMs ?? DEFAULT_HANGUP_FLOOR_MS,
      now: nowFn,
      sleep: operatorOptions.sleep,
    });

    entry.whispers = whispers;
    entry.requestHangup = ({ speech, audioStartedAt, audioDurationMs } = {}) => {
      if (typeof speech === 'string' && speech.trim()) lastHangupSpeech = speech;
      return hangupController.request({
        audioStartedAt: audioStartedAt ?? lastAudioAt ?? nowFn(),
        audioDurationMs: audioDurationMs ?? 0,
      });
    };

    const voiceCallbacks = {
      onAudio: payload => {
        if (!streamId) return;
        playbackBusy = true;
        lastAudioAt = nowFn();
        peer.send(outputAudio(config.carrier, streamId, payload));
        const markName = tracker.onAssistantAudio();
        if (markName) peer.send(playbackMark(config.carrier, streamId, markName));
      },
      onClear: () => {
        if (!streamId) return;
        playbackBusy = false;
        brainBusy = false;
        tracker.onClearSent();
        peer.send(clearAudio(config.carrier, streamId));
      },
      onCallerTurn: text => {
        brainBusy = true;
        tracker.onCallerTurn();
        const hit = shortcuts.match(text);
        if (!hit) return;
        if (hit.speech) {
          lastAssistantSpoken = hit.speech;
          session.note('assistant', hit.speech);
        }
        if (onShortcut) onShortcut({ callId, ...hit });
        brainBusy = false;
        if (hit.kind === 'hangup') {
          lastHangupSpeech = hit.speech || 'Goodbye.';
          hangupController.request({
            audioStartedAt: lastAudioAt ?? nowFn(),
            audioDurationMs: 0,
          });
        }
      },
      onAssistantText: text => {
        brainBusy = false;
        if (typeof text === 'string' && text.trim()) lastAssistantSpoken = text.trim();
        tracker.onAssistantResponse(text);
      },
      onClose: reason => closeAll(reason),
      onError: message => log(`[${callId}] ${message}`),
    };

    const connectVoice = async () => {
      const hasSecondary = accountPlan.eligible.some(slot => slot.id === 'elevenlabs-secondary');
      if (hasSecondary && config.voice !== 'realtime') {
        const waterfall = await runAccountWaterfall(accountPlan, async slot => {
          const slotUrl = config.voiceUrls?.[slot.id] || config.voiceUrls?.[slot.provider] || config.voiceUrl;
          const slotConfig = slot.provider === 'elevenlabs'
            ? {
                ...config,
                voice: 'elevenlabs',
                voiceKey: slot.apiKey,
                ownerAgent: slot.agentId,
                guestAgent: config.guestAgent || slot.agentId,
                voiceUrls: undefined,
                voiceUrl: slotUrl,
              }
            : {
                ...config,
                voice: 'gemini-live',
                geminiKey: slot.apiKey,
                voiceUrls: undefined,
                voiceUrl: slotUrl,
              };
          const voiceSession = await openVoiceSession(slotConfig, entry.call, session, voiceCallbacks);
          return { slot, voiceSession };
        }, {
          onFailure: (slotId, err) => log(`[${callId}] account slot ${slotId} failed: ${err.message}`),
        });
        session.setMeta?.({
          providerUsed: waterfall.result.slot.provider,
          usedFallback: waterfall.usedFallback,
          fallbackReason: waterfall.fallbackReason,
        });
        return {
          ...waterfall.result.voiceSession,
          accountSlot: waterfall.result.slot.id,
          usedFallback: waterfall.usedFallback,
          fallbackReason: waterfall.fallbackReason,
        };
      }
      return openVoiceSession(config, entry.call, session, voiceCallbacks);
    };

    peer.on('close', () => closeAll('telephony_closed'));

    peer.on('message', async msg => {
      if (msg.event === 'start') {
        if (streamId) return;
        const startedId = streamStart(config.carrier, msg, callId);
        if (!startedId) return closeAll('invalid_stream_start');
        streamId = startedId;
        whispers.start();
        try {
          upstream = await connectVoice();
        } catch (err) {
          log(`[${callId}] upstream connect failed: ${err.message}`);
          closeAll('upstream_connect_failed');
        }
        return;
      }

      if (msg.event === 'media' && streamId && upstream && isAudio(msg.media?.payload)) {
        upstream.sendAudio(msg.media.payload);
        return;
      }

      const ackName = playbackAckName(config.carrier, msg);
      if (ackName) {
        playbackBusy = false;
        tracker.onPlaybackAck(ackName);
        return;
      }

      if (streamId && isClearAck(config.carrier, msg, streamId)) {
        tracker.onClearAck();
        return;
      }

      if (msg.event === 'stop') {
        closeAll('telephony_stop');
      }
    });
  });

  return server;
}
