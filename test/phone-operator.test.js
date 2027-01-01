import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHangupTwiml, createHangupController, createQuickLookup, createRunControls,
  createShortcuts, createTaskWhispers,
} from '../src/phone-operator.js';

test('steer_run validates and forwards', async () => {
  const seen = [];
  const controls = createRunControls({ steer: async (id, text) => { seen.push([id, text]); return { ok: true }; } });
  assert.equal((await controls.steer_run({ runId: 'r1', instruction: '' })).code, 'invalid_instruction');
  assert.equal((await controls.steer_run({ runId: '../x', instruction: 'go' })).code, 'invalid_run');
  assert.equal((await controls.steer_run({ runId: 'r1', instruction: 'focus on tests' })).ok, true);
  assert.deepEqual(seen, [['r1', 'focus on tests']]);
});

test('xray_run and diff_summary speak short plain text', async () => {
  const controls = createRunControls({
    inspect: async () => ({ steps: [{ name: 'plan', status: 'done' }, { name: 'build https://x.test', status: 'running' }] }),
    diff: async () => ({ files: [{ path: 'a/b/one.js', added: 10, removed: 2 }, { path: 'two.js', added: 5, removed: 0 }] }),
  });
  const x = await controls.xray_run({ runId: 'r1' });
  assert.match(x.speech, /1 of 2 steps done/);
  assert.doesNotMatch(x.speech, /https?:/);
  const d = await controls.diff_summary({ runId: 'r1' });
  assert.match(d.speech, /2 files changed, 15 lines added and 2 removed/);
});

test('run controls survive a failing backend', async () => {
  const controls = createRunControls({ inspect: async () => { throw new Error('boom'); } });
  assert.equal((await controls.xray_run({ runId: 'r1' })).code, 'backend');
});

test('quick lookup covers ten topics and allows overrides', () => {
  const lookup = createQuickLookup({ hours: { answer: 'Nine to five.' } });
  assert.equal(lookup.topics.length, 10);
  assert.equal(lookup.lookup('what are your opening hours').speech, 'Nine to five.');
  assert.equal(lookup.lookup('qwerty').ok, false);
});

test('shortcuts run before the model', () => {
  const shortcuts = createShortcuts({ lastSpoken: () => 'It is done.' });
  assert.equal(shortcuts.match('goodbye').kind, 'hangup');
  assert.equal(shortcuts.match('sorry say that again').speech, 'It is done.');
  assert.equal(shortcuts.match('hold on').kind, 'hold');
  assert.equal(shortcuts.match('how much does it cost').kind, 'lookup');
  assert.equal(shortcuts.match('please summarise the quarterly numbers for the whole team today'), null);
});

test('hangup twiml ends with Hangup and strips markup', () => {
  const xml = buildHangupTwiml('Bye <b>now</b>');
  assert.ok(xml.endsWith('<Hangup/></Response>'));
  assert.doesNotMatch(xml, /<b>/);
});

test('hangup waits for the 2800 ms audio floor once', async () => {
  let clock = 1000; const sleeps = []; let teardowns = 0;
  const controller = createHangupController({
    teardown: async () => { teardowns += 1; }, now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms; },
  });
  const a = controller.request({ audioStartedAt: 1000, audioDurationMs: 1000 });
  const b = controller.request({ audioStartedAt: 1000 });
  assert.equal(a, b);
  await a;
  assert.deepEqual(sleeps, [2800]);
  assert.equal(teardowns, 1);
});

test('task whispers dedupe, pause while busy and defer on playback', () => {
  let brain = true; let playing = true; const said = [];
  const whispers = createTaskWhispers({ speak: text => said.push(text), isBrainBusy: () => brain, isPlaybackBusy: () => playing });
  assert.equal(whispers.add('Build started'), true);
  assert.equal(whispers.add('  build STARTED '), false);
  assert.equal(whispers.tick(), false);
  brain = false;
  assert.equal(whispers.tick(), false);
  playing = false;
  assert.equal(whispers.tick(), true);
  assert.deepEqual(said, ['Build started']);
  assert.equal(whispers.pending, 0);
});

test('task whispers tick on the configured interval', () => {
  let fn; let delay;
  const whispers = createTaskWhispers({ speak() {}, setTimer: (f, ms) => { fn = f; delay = ms; return 1; }, clearTimer() {} });
  whispers.start(); assert.equal(delay, 5000); assert.equal(typeof fn, 'function'); whispers.stop();
});
