import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCallerMemory, createContactDirectory, isSpamOrTrai140, loadContactDirectory, normalizePhone, sanitizeField, sanitizeText } from '../src/contacts.js';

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


test('sanitizeText redacts OTPs, UPI IDs, and long digit strings', () => {
  assert.equal(sanitizeText('My OTP 482910 for user@okhdfcbank'), 'My [redacted]');
  assert.equal(sanitizeText('Pay to alex@okaxis ref 987654321'), 'Pay to [upi] ref [digits]');
});

test('isSpamOrTrai140 detects TRAI-140 telemarketers and custom blocklist entries', () => {
  assert.equal(isSpamOrTrai140('+911408881234'), 'trai_140');
  assert.equal(isSpamOrTrai140('1401234567'), 'trai_140');
  assert.equal(isSpamOrTrai140('+15550100999', ['+1 (555) 010-0999']), 'spam_list');
  assert.equal(isSpamOrTrai140('+15550100200', ['+15550100999']), false);
});

test('createCallerMemory merges call and WhatsApp history chronologically with redaction', () => {
  const mem = createCallerMemory();
  mem.record('+15550100200', {
    channel: 'call',
    direction: 'inbound',
    summary: 'Asked about project timeline',
    at: '2026-12-12T10:00:00Z',
  });
  mem.record('+15550100200', {
    channel: 'whatsapp',
    direction: 'inbound',
    summary: 'Confirmed Friday 3pm, OTP 123456',
    at: '2026-12-12T11:30:00Z',
  });
  const packet = mem.formatContextPacket('+15550100200', { name: 'Alex Rivera', company: 'Northwind Studio' });
  assert.match(packet, /Caller: Alex Rivera \(Northwind Studio\)/);
  assert.match(packet, /\[2026-12-12T10:00 call\/inbound\] Asked about project timeline/);
  assert.match(packet, /\[2026-12-12T11:30 whatsapp\/inbound\] Confirmed Friday 3pm, \[redacted\]/);
});
