import { appendFile, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const FILLER_RE = /^(?:please stay|still working|one moment|just a second|let me check|this is a long task)/i;
const MAX_READ_BYTES = 512 * 1024;

export function createTimingTracker({ lane, callId, onEvent = () => {} }) {
  let turnStart = 0;
  let turnNumber = 0;
  let seq = 0;
  let measured = false;
  let confirmed = false;
  let checkpoint = null;
  let clearSentAt = 0;

  const firstAnswerMs = [];
  const clearAckMs = [];

  function emitFirstAnswer(chunk) {
    if (!chunk || !confirmed || measured || !turnStart) return;
    const sentMs = Math.max(0, chunk.sentAt - turnStart);
    const playedMs = chunk.playedAt !== null ? Math.max(0, chunk.playedAt - turnStart) : null;
    measured = true;
    firstAnswerMs.push(playedMs ?? sentMs);
    onEvent({
      ts: new Date(chunk.playedAt ?? chunk.sentAt).toISOString(),
      event: 'first_answer_played',
      lane,
      callId,
      turn: turnNumber,
      sent_ms: sentMs,
      ...(playedMs !== null && { played_ms: playedMs }),
    });
  }

  return {
    onCallerTurn(now = Date.now()) {
      turnStart = now;
      turnNumber += 1;
      measured = false;
      confirmed = false;
      checkpoint = null;
    },

    onAssistantAudio(now = Date.now()) {
      if (!turnStart || measured || checkpoint || now - turnStart >= 120_000) return null;
      const name = `first-audio-${++seq}`;
      checkpoint = { name, sentAt: now, playedAt: null };
      return name;
    },

    onAssistantResponse(text, now = Date.now()) {
      if (!turnStart || measured) return;
      if (typeof text === 'string' && FILLER_RE.test(text.trim())) {
        checkpoint = null;
        confirmed = false;
        return;
      }
      confirmed = true;
      if (checkpoint && checkpoint.playedAt !== null) {
        emitFirstAnswer(checkpoint);
      } else if (checkpoint && now - checkpoint.sentAt > 0) {
        // Wait for playback ack; flushPending will fall back to sent_ms if call ends first.
      }
    },

    onPlaybackAck(name, now = Date.now()) {
      if (!checkpoint || checkpoint.name !== name || checkpoint.playedAt !== null) return;
      checkpoint.playedAt = now;
      if (confirmed) emitFirstAnswer(checkpoint);
    },

    onClearSent(now = Date.now()) {
      if (clearSentAt && now - clearSentAt < 1500) return;
      clearSentAt = now;
      checkpoint = null;
      confirmed = false;
    },

    onClearAck(now = Date.now()) {
      if (!clearSentAt) return;
      const ackMs = Math.max(0, now - clearSentAt);
      clearSentAt = 0;
      clearAckMs.push(ackMs);
      onEvent({
        ts: new Date(now).toISOString(),
        event: 'audio_cleared',
        lane,
        callId,
        carrier_ack_ms: ackMs,
      });
    },

    finish() {
      if (checkpoint && confirmed && !measured) {
        emitFirstAnswer(checkpoint);
      }
      return {
        turns: turnNumber,
        first_answer_ms: [...firstAnswerMs],
        carrier_clear_ack_ms: [...clearAckMs],
      };
    },
  };
}

export async function appendTimingEvent(dataDir, event) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'timings.jsonl');
  await appendFile(file, JSON.stringify(event) + '\n', { mode: 0o600 });
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, median_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

export async function summarizeTimings(dataDir, { hours = 24, now = Date.now() } = {}) {
  const measures = {
    owner: { played: [], sent: [], clear: [] },
    guest: { played: [], sent: [], clear: [] },
  };
  const file = join(dataDir, 'timings.jsonl');
  let raw = '';
  try {
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      const length = Math.min(info.size, MAX_READ_BYTES);
      if (length > 0) {
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, info.size - length);
        raw = buffer.toString('utf8');
      }
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const cutoff = now - hours * 3600_000;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!Object.hasOwn(measures, row.lane) || !(Date.parse(row.ts) >= cutoff)) continue;
    const lane = measures[row.lane];
    if (row.event === 'first_answer_played') {
      if (Number.isFinite(row.played_ms) && row.played_ms >= 0) lane.played.push(row.played_ms);
      if (Number.isFinite(row.sent_ms) && row.sent_ms >= 0) lane.sent.push(row.sent_ms);
    } else if (row.event === 'audio_cleared' && Number.isFinite(row.carrier_ack_ms) && row.carrier_ack_ms >= 0) {
      lane.clear.push(row.carrier_ack_ms);
    }
  }

  return Object.fromEntries(Object.entries(measures).map(([lane, rows]) => [lane, {
    first_answer_played: stats(rows.played),
    first_answer_sent: stats(rows.sent),
    carrier_clear_ack: stats(rows.clear),
  }]));
}

async function main() {
  const args = process.argv.slice(2);
  let dataDir = process.env.DATA_DIR || './data';
  let hours = 24;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--data-dir' && args[i + 1]) dataDir = args[++i];
    else if (args[i] === '--hours' && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (Number.isFinite(parsed) && parsed > 0) hours = parsed;
    }
  }
  const summary = await summarizeTimings(dataDir, { hours });
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
