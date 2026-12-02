import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answerXml,
  clearAudio,
  identify,
  isAudio,
  isPhone,
  outputAudio,
  signature,
  streamStart,
  verifySignature,
} from '../src/telephony.js';

test('signature and verifySignature validate twilio and plivo requests', () => {
  const secret = 'test-secret';
  const url = 'https://bridge.example.com/webhook';
  const fields = { CallSid: 'CA123', From: '+15550100100', Direction: 'inbound' };

  const twilioSig = signature('twilio', secret, url, fields);
  assert.equal(verifySignature('twilio', secret, url, { 'x-twilio-signature': twilioSig }, fields), true);
  assert.equal(verifySignature('twilio', secret, url, { 'x-twilio-signature': 'wrong' }, fields), false);

  const plivoSig = signature('plivo', secret, url, fields, 'nonce-1');
  assert.equal(verifySignature('plivo', secret, url, {
    'x-plivo-signature-v3': plivoSig,
    'x-plivo-signature-v3-nonce': 'nonce-1',
  }, fields), true);
  assert.equal(verifySignature('plivo', secret, url, {
    'x-plivo-signature-v3': plivoSig,
    'x-plivo-signature-v3-nonce': 'nonce-2',
  }, fields), false);

  const streamSig = signature('twilio', secret, 'wss://bridge.example.com/stream/CA123', {});
  assert.equal(verifySignature('twilio', secret, 'https://bridge.example.com/stream/CA123', {
    'x-twilio-signature': streamSig,
  }, {}, true), true);
});

test('identify enforces owner vs guest lane and blocks forwarded or outbound calls from owner lane', () => {
  const owners = new Set(['+15550100100']);
  assert.deepEqual(
    identify('twilio', { CallSid: 'CA1', From: '+15550100100', Direction: 'inbound' }, owners),
    { id: 'CA1', caller: '+15550100100', lane: 'owner' },
  );
  assert.deepEqual(
    identify('twilio', { CallSid: 'CA2', From: '+15550100200', Direction: 'inbound' }, owners),
    { id: 'CA2', caller: '+15550100200', lane: 'guest' },
  );
  assert.equal(
    identify('twilio', { CallSid: 'CA3', From: '+15550100100', Direction: 'inbound', ForwardedFrom: '+15550100999' }, owners).lane,
    'guest',
  );
  assert.equal(
    identify('plivo', { CallUUID: 'PL1', From: '+15550100100', Direction: 'outbound' }, owners).lane,
    'guest',
  );
  assert.equal(identify('twilio', { From: '+15550100100' }, owners), null);
});

test('telephony XML and media helpers format twilio and plivo payloads', () => {
  assert.equal(isPhone('+15550100100'), true);
  assert.equal(isPhone('5550100'), false);
  assert.equal(isAudio(Buffer.from('abcd').toString('base64')), true);
  assert.equal(isAudio('not!base64'), false);

  assert.match(answerXml('twilio', 'wss://bridge.example.com/stream/CA1'), /<Connect><Stream url="wss:\/\/bridge\.example\.com\/stream\/CA1"\/><\/Connect>/);
  assert.match(answerXml('plivo', 'wss://bridge.example.com/stream/PL1'), /<Stream bidirectional="true"/);

  assert.equal(streamStart('twilio', {
    start: { streamSid: 'MZ1', callSid: 'CA1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
  }, 'CA1'), 'MZ1');
  assert.equal(streamStart('plivo', {
    start: { streamId: 'ST1', callId: 'PL1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } },
  }, 'PL1'), 'ST1');

  assert.equal(outputAudio('twilio', 'MZ1', 'AAAA').event, 'media');
  assert.equal(outputAudio('plivo', 'ST1', 'AAAA').event, 'playAudio');
  assert.equal(clearAudio('twilio', 'MZ1').event, 'clear');
  assert.equal(clearAudio('plivo', 'ST1').event, 'clearAudio');
});
