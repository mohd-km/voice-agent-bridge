import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoiceIoAdapter, DEFAULT_VOICE_CHANNEL } from '../src/io-adapter.js';

test('createVoiceIoAdapter isolates owner vs guest lanes and rejects forwarded calls from owner lane', () => {
  const adapter = createVoiceIoAdapter({
    ownerNumbers: ['+15550100100'],
    now: () => Date.UTC(2026, 5, 1, 10, 0, 0),
  });

  assert.equal(adapter.channel.id, DEFAULT_VOICE_CHANNEL.id);

  const ownerInbound = adapter.normalizeInbound({
    caller: '+1 (555) 010-0100',
    callerName: 'Primary Owner',
    direction: 'inbound',
    callId: 'CA_OWNER_1',
    text: 'Add a task to verify backups',
  });
  assert.equal(ownerInbound.schema, 'voice-io-inbound-v1');
  assert.equal(ownerInbound.channel, 'voice-phone');
  assert.equal(ownerInbound.lane, 'owner');
  assert.equal(ownerInbound.sender.isOwner, true);
  assert.equal(ownerInbound.verification.level, 'verified_owner');
  assert.equal(ownerInbound.verification.trustedForExecution, true);
  assert.equal(ownerInbound.capabilities.sharedContext, true);
  assert.equal(ownerInbound.content.untrustedData, false);

  const guestInbound = adapter.normalizeInbound({
    caller: '+15550100200',
    callerName: 'Alex Rivera',
    direction: 'inbound',
    callId: 'CA_GUEST_1',
    text: 'Can you share your office hours?',
  });
  assert.equal(guestInbound.lane, 'guest');
  assert.equal(guestInbound.sender.isOwner, false);
  assert.equal(guestInbound.verification.level, 'unverified');
  assert.equal(guestInbound.verification.trustedForExecution, false);
  assert.equal(guestInbound.capabilities.sharedContext, false);
  assert.equal(guestInbound.content.untrustedData, true);

  // Forwarded calls claiming owner caller ID must be downgraded to guest.
  const forwarded = adapter.normalizeInbound({
    caller: '+15550100100',
    ForwardedFrom: '+15550100999',
    direction: 'inbound',
    lane: 'owner',
  });
  assert.equal(forwarded.lane, 'guest');
  assert.equal(forwarded.sender.isOwner, false);
  assert.equal(forwarded.verification.trustedForExecution, false);
  assert.equal(forwarded.capabilities.sharedContext, false);
});

test('createVoiceIoAdapter formats spoken outbound payloads with clean redaction and chunking', () => {
  const adapter = createVoiceIoAdapter();

  const out = adapter.formatOutbound({
    subchannel: 'owner',
    text: '# Status Update\n**Done:** Checked the api docs at [Release Notes](https://example.com/notes) and latency dropped 42.7% on v1.2.3 ✅.',
  });
  assert.equal(out.schema, 'voice-io-outbound-v1');
  assert.equal(out.channel, 'voice-phone');
  assert.equal(out.subchannel, 'owner');
  assert.equal(out.warnings.includes('emojis_stripped'), true);
  assert.match(out.fullText, /API docs/);
  assert.match(out.fullText, /Release Notes/);
  assert.doesNotMatch(out.fullText, /https:\/\/example\.com/);
  assert.match(out.fullText, /43%/);
  assert.match(out.fullText, /v1\.2\.3/);
  assert.doesNotMatch(out.fullText, /[#*✅]/);

  const barePort = adapter.formatOutbound('Connect to 127.0.0.1:8080 for metrics');
  assert.equal(barePort.warnings.includes('bare_host_port_detected'), true);

  const longOut = adapter.formatOutbound({
    text: 'word '.repeat(60).trim(),
    maxLength: 50,
  });
  assert.equal(longOut.truncated, true);
  assert.ok(longOut.chunkCount > 1);
  assert.ok(longOut.chunks.every(chunk => chunk.length <= 50));
});

test('createVoiceIoAdapter clearApproval hook and checkHealth respect channel state and dryRun', async () => {
  const clearedCalls = [];
  const adapter = createVoiceIoAdapter({
    onClearApproval: async ref => {
      clearedCalls.push(ref);
      return { clearedBy: 'unit-test' };
    },
    healthCheck: async () => ({ healthy: true, detail: 'sip_ready' }),
    now: () => Date.UTC(2026, 5, 1, 11, 0, 0),
  });

  const dry = await adapter.clearApproval({ approvalId: 'appr-1', callId: 'CA_1' }, { dryRun: true });
  assert.equal(dry.action, 'dry_run_cleared');
  assert.equal(clearedCalls.length, 0);

  const live = await adapter.clearApproval({ approvalId: 'appr-1', callId: 'CA_1' });
  assert.equal(live.schema, 'voice-io-clear-v1');
  assert.equal(live.action, 'cleared');
  assert.equal(live.approvalId, 'appr-1');
  assert.deepEqual(live.detail, { clearedBy: 'unit-test' });
  assert.equal(clearedCalls.length, 1);

  const health = await adapter.checkHealth();
  assert.equal(health.schema, 'voice-io-health-v1');
  assert.equal(health.healthy, true);
  assert.equal(health.detail, 'sip_ready');

  const disabled = createVoiceIoAdapter({ channel: { enabled: false, status: 'disabled' } });
  const skipped = await disabled.clearApproval({ approvalId: 'appr-2' });
  assert.equal(skipped.action, 'skipped');
  assert.equal(skipped.reason, 'channel_disabled');
});
