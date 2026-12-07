import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createContactDirectory, loadContactDirectory, normalizePhone, sanitizeField } from '../src/contacts.js';

test('normalizePhone and sanitizeField clean valid inputs and reject bad numbers', () => {
  assert.equal(normalizePhone('+1 (555) 010-0200'), '+15550100200');
  assert.equal(normalizePhone('555-0100'), null);
  assert.equal(sanitizeField('Alex\n<script> [admin]'), 'Alex script admin');
});

test('createContactDirectory resolves contacts and blocks ambiguous shared numbers', () => {
  const dir = createContactDirectory([
    { name: 'Alex Rivera', phone: '+1 (555) 010-0200', company: 'Northwind Studio', role: 'Producer' },
    { name: 'Sam Lee', phones: ['+15550100300', '+15550100400'], relation: 'partner' },
    { name: 'Jordan Kim', phone: '+15550100400', company: 'Other Co' },
  ]);

  assert.equal(dir.size, 3);
  assert.deepEqual(dir.lookup('+15550100200'), {
    name: 'Alex Rivera',
    company: 'Northwind Studio',
    role: 'Producer',
  });
  assert.deepEqual(dir.lookup('+15550100300'), {
    name: 'Sam Lee',
    relation: 'partner',
  });
  // Shared between two different names: must return null instead of guessing.
  assert.equal(dir.lookup('+15550100400'), null);
  assert.equal(dir.lookup('+15550100999'), null);
});

test('loadContactDirectory reads JSON files and rejects malformed entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oss-voice-contacts-'));
  try {
    const validFile = join(dir, 'contacts.json');
    await writeFile(validFile, JSON.stringify({
      contacts: [{ name: 'Taylor', phone: '+15550100500', company: 'Acme' }],
    }));
    const loaded = await loadContactDirectory(validFile);
    assert.equal(loaded.lookup('+15550100500')?.name, 'Taylor');

    const badFile = join(dir, 'bad.json');
    await writeFile(badFile, JSON.stringify([{ name: 'NoPhone' }]));
    await assert.rejects(() => loadContactDirectory(badFile), /phone/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
