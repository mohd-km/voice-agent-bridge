import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCall, createStore, toolDefinitions } from '../src/tools.js';

test('toolDefinitions strictly separates owner and guest tools', () => {
  const ownerTools = toolDefinitions('owner').map(t => t.name);
  const guestTools = toolDefinitions('guest').map(t => t.name);
  assert.deepEqual(ownerTools, ['add_task', 'set_reminder', 'dispatch_job']);
  assert.deepEqual(guestTools, ['public_faq', 'take_message', 'request_callback']);
});

test('createCall blocks private tools in guest lane and persists summaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-tools-'));
  try {
    const store = createStore(dir);
    const faq = { hours: 'Open 9-5.' };

    const guestCall = createCall({ id: 'C-GUEST', caller: '+15550100200', lane: 'guest' }, store, faq, () => {});
    const denied = await guestCall.tool('t1', 'add_task', { text: 'steal data' });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'forbidden');

    const faqRes = await guestCall.tool('t2', 'public_faq', { topic: 'hours' });
    assert.deepEqual(faqRes, { ok: true, answer: 'Open 9-5.' });

    const msgRes = await guestCall.tool('t3', 'take_message', { message: 'Call me back' });
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.status, 'saved');

    guestCall.note('caller', 'What are your hours?');
    const summaryId = await guestCall.finish('completed');
    const summary = JSON.parse(await readFile(join(dir, 'guest-summaries', `${summaryId}.json`), 'utf8'));
    assert.equal(summary.lane, 'guest');
    assert.equal(summary.actions.length, 3);
    assert.equal(summary.transcript.length, 1);

    const ownerCall = createCall({ id: 'C-OWNER', caller: '+15550100100', lane: 'owner' }, store, faq, () => {});
    const future = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const remRes = await ownerCall.tool('o1', 'set_reminder', { text: 'Check deploy', due_at: future });
    assert.equal(remRes.ok, true);

    const sameRes = await ownerCall.tool('o1', 'set_reminder', { text: 'Check deploy', due_at: future });
    assert.deepEqual(sameRes, remRes);

    const jobRes = await ownerCall.tool('o2', 'dispatch_job', { request: 'Run audit' });
    assert.equal(jobRes.ok, true);
    assert.equal(jobRes.status, 'queued');
    await ownerCall.finish('completed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
