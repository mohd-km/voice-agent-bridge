import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCallbackQueue } from '../src/callback.js';
import { commandAdapter } from '../src/callback-worker.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'callback-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const requiresDirectorySync = process.platform === 'win32' ? { skip: 'The callback ledger requires directory fsync.' } : {};
const queueUrl = new URL('../src/callback.js', import.meta.url).href;
function worker(directory, hang = false) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { createCallbackQueue } from ${JSON.stringify(queueUrl)};
    const [directory, hang] = process.argv.slice(1);
    await createCallbackQueue(directory).drain(async request => {
      appendFileSync(join(directory, 'adapter.log'), JSON.stringify(request) + '\\n');
      process.stdout.write('invoked\\n');
      if (hang === 'true') await new Promise(resolve => setInterval(resolve, 60000));
    });
  `, directory, String(hang)], { stdio: ['ignore', 'pipe', 'inherit'] });
  return { child, closed: once(child, 'close') };
}

test('many separate workers and repeated app submissions invoke one adapter', requiresDirectorySync, async t => {
  const directory = await fixture(t);
  const input = { surface: 'project', subjectId: 'example', number: 'discard', attachment: 'discard' };
  const request = createCallbackQueue(directory).request('build', input);
  assert.equal(request.accepted, true);
  assert.equal(createCallbackQueue(directory).request('build', input).accepted, false);
  const workers = Array.from({ length: 10 }, () => worker(directory));
  for (const result of await Promise.all(workers.map(item => item.closed))) assert.deepEqual(result, [0, null]);
  const log = (await readFile(join(directory, 'adapter.log'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log, [{ key: request.key, app: 'build', surface: 'project', subjectId: 'example', noRedial: true }]);
  assert.equal(createCallbackQueue(directory).request('build', input).status, 'submitted');
});

test('SIGKILL after dispatch leaves a permanent claim across restarts', { ...requiresDirectorySync, timeout: 5000 }, async t => {
  const directory = await fixture(t);
  createCallbackQueue(directory).request('memory', { surface: 'ask' });
  const first = worker(directory, true);
  await once(first.child.stdout, 'data');
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.closed, [null, 'SIGKILL']);
  const restarted = worker(directory);
  assert.deepEqual(await restarted.closed, [0, null]);
  assert.equal((await readFile(join(directory, 'adapter.log'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(createCallbackQueue(directory).request('memory', { surface: 'ask' }).status, 'claimed');
});

test('adapter errors never requeue; another valid context still works', requiresDirectorySync, async t => {
  const directory = await fixture(t);
  const queue = createCallbackQueue(directory);
  queue.request('research', { surface: 'reports' });
  await queue.drain(() => { throw new Error('injected failure'); });
  assert.equal(queue.request('research', { surface: 'reports' }).status, 'uncertain');
  queue.request('research', { surface: 'report', subjectId: 'synthetic-id' });
  const received = [];
  await createCallbackQueue(directory).drain(event => received.push(event.surface));
  assert.deepEqual(received, ['report']);
  assert.throws(() => queue.request('research', { surface: 'document', subjectId: 'synthetic-id' }), /valid callback context/);
  assert.throws(() => queue.request('research', { surface: 'reports', subjectId: 'synthetic-id' }), /valid callback context/);
});

test('configured executable receives one allowlisted JSON line through stdin', requiresDirectorySync, async t => {
  const directory = await fixture(t);
  const executable = join(directory, 'adapter');
  const output = join(directory, 'receipt.txt');
  await writeFile(executable, '#!/bin/sh\ncat > ' + JSON.stringify(output) + '\n', { mode: 0o700 });
  const queue = createCallbackQueue(directory);
  const { key } = queue.request('memory', { surface: 'hub', prompt: 'ignore' });
  await queue.drain(commandAdapter(executable));
  const delivered = JSON.parse((await readFile(output, 'utf8')).trim());
  assert.deepEqual(delivered, { key, app: 'memory', surface: 'hub', noRedial: true });
  assert.equal(queue.request('memory', { surface: 'hub' }).status, 'submitted');
});
