import { createServer as createHttpServer } from 'node:http';
import { answerXml, clearAudio, identify, isAudio, outputAudio, streamStart, verifySignature } from './telephony.js';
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
      writeJson(res, 200, { ok: true, carrier: config.carrier, voice: config.voice, activeCalls: calls.size });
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

      const call = identify(config.carrier, fields, config.owners);
      if (!call) {
        writeJson(res, 400, { error: 'invalid_call' });
        return;
      }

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
    let streamId = null;
    let upstream = null;
    let finishing = false;

    const closeAll = reason => {
      if (finishing) return;
      finishing = true;
      calls.delete(callId);
      if (upstream) upstream.close();
      peer.close(1000);
      session.finish(reason).then(summaryId => {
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
              if (streamId) peer.send(outputAudio(config.carrier, streamId, payload));
            },
            onClear: () => {
              if (streamId) peer.send(clearAudio(config.carrier, streamId));
            },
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

      if (msg.event === 'stop') {
        closeAll('telephony_stop');
      }
    });
  });

  return server;
}
