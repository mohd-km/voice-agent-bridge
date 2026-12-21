import { createServer as createHttpServer } from 'node:http';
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

function readFormBody(req) {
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
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(Object.fromEntries(new URLSearchParams(raw)));
    });
    req.on('error', reject);
  });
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

export function createBridgeServer(config, { store = createStore(config.dataDir), log = console.error, onSummary } = {}) {
  const calls = new Map();

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url || '/', config.origin);
    if (req.method === 'GET' && url.pathname === '/health') {
      writeJson(res, 200, {
        ok: true,
        carrier: config.carrier,
        voice: config.voice,
        laneRouting: config.laneRouting,
        personas: config.personas ? config.personas.list().map(item => item.id) : [],
        activeCalls: calls.size,
      });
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

    const closeAll = reason => {
      if (finishing) return;
      finishing = true;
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

    peer.on('close', () => closeAll('telephony_closed'));

    peer.on('message', async msg => {
      if (msg.event === 'start') {
        if (streamId) return;
        const startedId = streamStart(config.carrier, msg, callId);
        if (!startedId) return closeAll('invalid_stream_start');
        streamId = startedId;
        try {
          upstream = await openVoiceSession(config, entry.call, session, {
            onAudio: payload => {
              if (!streamId) return;
              peer.send(outputAudio(config.carrier, streamId, payload));
              const markName = tracker.onAssistantAudio();
              if (markName) peer.send(playbackMark(config.carrier, streamId, markName));
            },
            onClear: () => {
              if (!streamId) return;
              tracker.onClearSent();
              peer.send(clearAudio(config.carrier, streamId));
            },
            onCallerTurn: () => tracker.onCallerTurn(),
            onAssistantText: text => tracker.onAssistantResponse(text),
            onClose: reason => closeAll(reason),
            onError: message => log(`[${callId}] ${message}`),
          });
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
