import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDualOutput, buildTurnDualOutput } from '../src/dual-output.js';
import { createPersonaRegistry } from '../src/personas.js';
import { createCall, createStore } from '../src/tools.js';

test('buildDualOutput produces a speech-ready spoken brief and structured JSON + Markdown written log', () => {
  const persona = createPersonaRegistry().resolve({ lane: 'owner', provider: 'gemini-live' });
  const output = buildDualOutput({
    callId: 'CA-DUAL-1',
    lane: 'owner',
    providerUsed: 'gemini-live',
    usedFallback: false,
    persona,
    startedAt: '2026-12-21T10:00:00.000Z',
    endedAt: '2026-12-21T10:01:30.000Z',
    reason: 'telephony_stop',
    actions: [
      { tool: 'add_task', outcome: 'saved', detail: 'Send quarterly deck', id: 'task-1' },
      { tool: 'dispatch_job', outcome: 'queued', detail: 'Compile market summary', id: 'job-2' },
    ],
    transcript: [
      { role: 'caller', text: 'Add a task to send the quarterly deck and queue a market summary.' },
      { role: 'assistant', text: 'Done. Saved the task and queued the market summary.' },
    ],
  });

  assert.equal(typeof output.spokenBrief, 'string');
  assert.ok(output.spokenBrief.length > 0 && output.spokenBrief.length <= 220);
  assert.match(output.spokenBrief, /gemini-live/);
  assert.doesNotMatch(output.spokenBrief, /[*_`#]/);

  assert.equal(output.writtenLog.json.callId, 'CA-DUAL-1');
  assert.equal(output.writtenLog.json.lane, 'owner');
  assert.equal(output.writtenLog.json.providerUsed, 'gemini-live');
  assert.equal(output.writtenLog.json.usedFallback, false);
  assert.equal(output.writtenLog.json.persona.id, 'executive-assistant');
  assert.equal(output.writtenLog.json.decisions.length, 2);
  assert.equal(output.writtenLog.json.actionItems.length, 2);
  assert.equal(output.writtenLog.json.actionItems[0].kind, 'task');
  assert.equal(output.writtenLog.json.actionItems[1].kind, 'background_job');

  assert.match(output.writtenLog.markdown, /# Call Log: CA-DUAL-1/);
  assert.match(output.writtenLog.markdown, /\*\*Provider:\*\* gemini-live \(primary\)/);
  assert.match(output.writtenLog.markdown, /## Spoken Brief/);
  assert.match(output.writtenLog.markdown, /## Decisions/);
  assert.match(output.writtenLog.markdown, /## Action Items/);
  assert.match(output.writtenLog.markdown, /Send quarterly deck/);
});

test('buildDualOutput records failover metadata and blocked guest actions', () => {
  const persona = createPersonaRegistry().resolve({ lane: 'guest', provider: 'gemini-live' });
  const output = buildDualOutput({
    callId: 'CA-DUAL-2',
    lane: 'guest',
    providerUsed: 'gemini-live',
    usedFallback: true,
    fallbackReason: 'elevenlabs 503',
    persona,
    contact: { name: 'Samira Patel', company: 'Harbor Logistics' },
    actions: [
      { tool: 'add_task', outcome: 'forbidden' },
      { tool: 'take_message', outcome: 'saved', detail: 'Delivery arrives at 4 pm', id: 'msg-1' },
    ],
    transcript: [
      { role: 'caller', text: 'Delivery arrives at 4 pm.' },
      { role: 'assistant', text: 'Saved your message.' },
    ],
  });

  assert.equal(output.writtenLog.json.usedFallback, true);
  assert.equal(output.writtenLog.json.fallbackReason, 'elevenlabs 503');
  assert.ok(output.writtenLog.json.decisions.some(item => /Blocked add_task/.test(item)));
  assert.equal(output.writtenLog.json.actionItems.length, 1);
  assert.equal(output.writtenLog.json.actionItems[0].kind, 'message');
  assert.match(output.writtenLog.markdown, /fallback from primary: elevenlabs 503/);
  assert.match(output.writtenLog.markdown, /Samira Patel/);
});

test('buildTurnDualOutput returns speech-ready brief and structured turn log', () => {
  const persona = createPersonaRegistry().resolve({ lane: 'outbound', provider: 'elevenlabs' });
  const turn = buildTurnDualOutput({
    callId: 'CA-TURN-1',
    lane: 'outbound',
    turnIndex: 1,
    callerText: 'Yes, pickup is confirmed for 5 pm.',
    assistantText: '**Confirmed** pickup for 5 pm.',
    providerUsed: 'elevenlabs',
    usedFallback: false,
    persona,
  });

  assert.equal(turn.spokenBrief, 'Confirmed pickup for 5 pm.');
  assert.equal(turn.writtenLog.turnIndex, 1);
  assert.equal(turn.writtenLog.providerUsed, 'elevenlabs');
  assert.equal(turn.writtenLog.persona.id, 'direct-coordinator');
});

test('createCall persists dual-output spokenBrief, writtenLog, and turnOutputs in call summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-dual-'));
  try {
    const store = createStore(dir);
    const persona = createPersonaRegistry().resolve({ lane: 'owner', provider: 'gemini-live' });
    const session = createCall(
      { id: 'CA-INT-1', lane: 'owner', caller: '+15550100100' },
      store,
      {},
      () => {}
    );
    session.setMeta({ providerUsed: 'gemini-live', usedFallback: false, persona });
    session.note('caller', 'Add a task to review the launch checklist.');
    const res = await session.tool('call-1', 'add_task', { text: 'Review the launch checklist' });
    assert.equal(res.ok, true);
    session.note('assistant', 'Saved your task to review the launch checklist.');

    const summaryId = await session.finish('telephony_stop');
    const saved = JSON.parse(await readFile(join(dir, 'owner-summaries', `${summaryId}.json`), 'utf8'));

    assert.equal(saved.providerUsed, 'gemini-live');
    assert.equal(saved.usedFallback, false);
    assert.equal(saved.persona.id, 'executive-assistant');
    assert.match(saved.spokenBrief, /Review the launch checklist/);
    assert.equal(saved.writtenLog.json.actionItems.length, 1);
    assert.match(saved.writtenLog.markdown, /# Call Log: CA-INT-1/);
    assert.equal(saved.turnOutputs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
