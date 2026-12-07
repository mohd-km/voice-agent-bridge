import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendTimingEvent, createTimingTracker, summarizeTimings } from '../src/timings.js';

test('createTimingTracker measures first answer, ignores holding fillers, and tracks clear ack', () => {
  const events = [];
  const tracker = createTimingTracker({ lane: 'owner', callId: 'CA-1', onEvent: e => events.push(e) });

  tracker.onCallerTurn(1000);
  const fillerMark = tracker.onAssistantAudio(1200);
  assert.equal(fillerMark, 'first-audio-1');
  // Holding filler clears pending checkpoint so the real answer is measured instead.
  tracker.onAssistantResponse('Please stay on the line while I check.', 1250);
  tracker.onPlaybackAck(fillerMark, 1300);
  assert.equal(events.length, 0);

  const realMark = tracker.onAssistantAudio(1800);
  assert.equal(realMark, 'first-audio-2');
  tracker.onAssistantResponse('Added your task to review Q3 numbers.', 1850);
  tracker.onPlaybackAck(realMark, 1950);

  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'first_answer_played');
  assert.equal(events[0].sent_ms, 800);
  assert.equal(events[0].played_ms, 950);

  tracker.onClearSent(2500);
  tracker.onClearAck(2580);
  assert.equal(events.length, 2);
  assert.equal(events[1].event, 'audio_cleared');
  assert.equal(events[1].carrier_ack_ms, 80);

  const snapshot = tracker.finish();
  assert.deepEqual(snapshot, {
    turns: 1,
    first_answer_ms: [950],
    carrier_clear_ack_ms: [80],
  });
});

test('summarizeTimings aggregates median and p95 per lane within the time window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-timings-'));
  try {
    const now = Date.parse('2026-12-07T12:00:00Z');
    await appendTimingEvent(dir, { ts: '2026-12-07T11:00:00Z', event: 'first_answer_played', lane: 'owner', sent_ms: 400, played_ms: 500 });
    await appendTimingEvent(dir, { ts: '2026-12-07T11:30:00Z', event: 'first_answer_played', lane: 'owner', sent_ms: 800, played_ms: 1000 });
    await appendTimingEvent(dir, { ts: '2026-12-07T11:45:00Z', event: 'audio_cleared', lane: 'owner', carrier_ack_ms: 65 });
    // Older than 24h window: excluded.
    await appendTimingEvent(dir, { ts: '2026-12-05T10:00:00Z', event: 'first_answer_played', lane: 'guest', sent_ms: 9999, played_ms: 9999 });

    const summary = await summarizeTimings(dir, { hours: 24, now });
    assert.deepEqual(summary.owner.first_answer_played, { samples: 2, median_ms: 500, p95_ms: 1000 });
    assert.deepEqual(summary.owner.carrier_clear_ack, { samples: 1, median_ms: 65, p95_ms: 65 });
    assert.deepEqual(summary.guest.first_answer_played, { samples: 0, median_ms: null, p95_ms: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
