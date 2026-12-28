import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOutboundGuard,
  createOutboundGuardFromEnv,
  isQuietHoursActive,
  parseQuietHours,
} from '../src/outbound-guard.js';

test('createOutboundGuard enforces E.164 validation, blocklist, and allowlist precedence', () => {
  const guard = createOutboundGuard({
    allowlist: ['+1 (555) 010-0200', '+15550100300'],
    blocklist: ['+15550100300', '+15550100999'],
    requireApproval: true,
  });

  const invalid = guard.check({ to: '555-0100', approved: true });
  assert.equal(invalid.allowed, false);
  assert.equal(invalid.code, 'invalid_number');

  // Blocklist takes precedence even when the number is also in allowlist.
  const blockedOverlap = guard.check({ to: '+15550100300', approved: true });
  assert.equal(blockedOverlap.allowed, false);
  assert.equal(blockedOverlap.code, 'blocklisted');

  const notAllowlisted = guard.check({ to: '+15550100400', approved: true });
  assert.equal(notAllowlisted.allowed, false);
  assert.equal(notAllowlisted.code, 'not_allowlisted');

  const traiSpam = guard.check({ to: '+1408881234', approved: true });
  assert.equal(traiSpam.allowed, false);
  assert.equal(traiSpam.code, 'spam_blocked');

  const permitted = guard.check({ to: '+15550100200', approved: true, approvalId: 'appr-1' });
  assert.equal(permitted.allowed, true);
  assert.equal(permitted.code, 'ok');
  assert.equal(permitted.to, '+15550100200');
  assert.equal(permitted.approvalId, 'appr-1');
});

test('createOutboundGuard enforces approval gating and non-mutating dry-run checks', () => {
  const guard = createOutboundGuard({
    maxCallsPerWindow: 1,
    requireApproval: true,
  });

  const unapproved = guard.check({ to: '+15550100200' });
  assert.equal(unapproved.allowed, false);
  assert.equal(unapproved.code, 'approval_required');

  // Dry-run passes policy checks without requiring live approval and without consuming quota.
  const dryRun = guard.authorizeAndRecord({ to: '+15550100200', dryRun: true });
  assert.equal(dryRun.allowed, true);
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.code, 'dry_run_ok');
  assert.equal(dryRun.remainingInWindow, 1);

  const live = guard.authorizeAndRecord({ to: '+15550100200', approved: true });
  assert.equal(live.allowed, true);
  assert.equal(live.remainingInWindow, 0);
});

test('createOutboundGuard enforces sliding-window rate limits and per-number cooldowns', () => {
  let clock = Date.UTC(2026, 5, 1, 14, 0, 0);
  const guard = createOutboundGuard({
    maxCallsPerWindow: 2,
    windowMs: 60 * 60 * 1000,
    perNumberCooldownMs: 30 * 60 * 1000,
    shortDropCooldownMs: 15 * 60 * 1000,
    shortDropMaxSec: 20,
    requireApproval: false,
    now: () => clock,
  });

  const first = guard.authorizeAndRecord({ to: '+15550100200', outcome: 'completed', durationSec: 45 });
  assert.equal(first.allowed, true);
  assert.equal(first.remainingInWindow, 1);

  // Immediate repeat to same number hits per-number cooldown.
  const cooldownHit = guard.check({ to: '+15550100200' });
  assert.equal(cooldownHit.allowed, false);
  assert.equal(cooldownHit.code, 'number_cooldown');

  // Different number consumes the second slot in the window.
  const second = guard.authorizeAndRecord({ to: '+15550100300', outcome: 'no_answer', durationSec: 5 });
  assert.equal(second.allowed, true);
  assert.equal(second.remainingInWindow, 0);

  // Third distinct number hits window rate limit.
  const limited = guard.check({ to: '+15550100400' });
  assert.equal(limited.allowed, false);
  assert.equal(limited.code, 'rate_limited');
  assert.ok(limited.retryAfterMs > 0);

  // Force bypasses rate limit & cooldown (when global hold is off).
  const forced = guard.check({ to: '+15550100200', force: true });
  assert.equal(forced.allowed, true);
  assert.equal(forced.forced, true);

  // Advance clock past 60m window; both window and cooldown expire.
  clock += 61 * 60 * 1000;
  const afterWindow = guard.check({ to: '+15550100200' });
  assert.equal(afterWindow.allowed, true);
  assert.equal(afterWindow.remainingInWindow, 2);
});

test('quiet-hours guard handles overnight and same-day windows across time zones', () => {
  const overnight = parseQuietHours('22:00-08:00@UTC');
  assert.equal(isQuietHoursActive(overnight, Date.UTC(2026, 5, 1, 23, 30)).active, true);
  assert.equal(isQuietHoursActive(overnight, Date.UTC(2026, 5, 1, 7, 59)).active, true);
  assert.equal(isQuietHoursActive(overnight, Date.UTC(2026, 5, 1, 8, 0)).active, false);
  assert.equal(isQuietHoursActive(overnight, Date.UTC(2026, 5, 1, 14, 0)).active, false);

  const daytime = parseQuietHours({ startHour: 12, endHour: 14, timeZone: 'UTC' });
  assert.equal(isQuietHoursActive(daytime, Date.UTC(2026, 5, 1, 12, 15)).active, true);
  assert.equal(isQuietHoursActive(daytime, Date.UTC(2026, 5, 1, 14, 1)).active, false);

  assert.throws(() => parseQuietHours('25:00-08:00@UTC'), /startHour/);
  assert.throws(() => parseQuietHours('bad-spec'), /Invalid quiet hours/);

  let clock = Date.UTC(2026, 5, 1, 23, 15);
  const guard = createOutboundGuard({
    quietHours: '22:00-08:00@UTC',
    requireApproval: false,
    now: () => clock,
  });

  const blockedQuiet = guard.check({ to: '+15550100200' });
  assert.equal(blockedQuiet.allowed, false);
  assert.equal(blockedQuiet.code, 'quiet_hours');

  const bypassed = guard.check({ to: '+15550100200', bypassQuietHours: true });
  assert.equal(bypassed.allowed, true);

  clock = Date.UTC(2026, 5, 2, 10, 0);
  assert.equal(guard.check({ to: '+15550100200' }).allowed, true);
});

test('global hold fails closed against force and allows optional owner test only', () => {
  const guard = createOutboundGuard({
    ownerNumbers: ['+15550100100'],
    globalHold: true,
    holdReason: 'maintenance window',
    allowOwnerTestOnly: true,
    requireApproval: false,
  });

  const externalBlocked = guard.check({ to: '+15550100200', force: true });
  assert.equal(externalBlocked.allowed, false);
  assert.equal(externalBlocked.code, 'global_hold');

  const ownerAllowed = guard.check({ to: '+15550100100', ownerTest: true });
  assert.equal(ownerAllowed.allowed, true);

  guard.setHold(false);
  assert.equal(guard.check({ to: '+15550100200' }).allowed, true);
});

test('createOutboundGuardFromEnv wires optional environment configuration cleanly', () => {
  const guard = createOutboundGuardFromEnv(
    {
      OWNER_PHONE_NUMBERS: '+15550100100',
      OUTBOUND_ALLOWLIST: '+15550100200,+15550100300',
      OUTBOUND_BLOCKLIST: '+15550100300',
      OUTBOUND_RATE_LIMIT: '3',
      OUTBOUND_RATE_WINDOW_SEC: '1800',
      OUTBOUND_COOLDOWN_SEC: '300',
      OUTBOUND_QUIET_HOURS: '22:00-07:00@UTC',
      OUTBOUND_REQUIRE_APPROVAL: 'true',
    },
    { now: () => Date.UTC(2026, 5, 1, 12, 0) },
  );

  const state = guard.getState();
  assert.equal(state.maxCallsPerWindow, 3);
  assert.equal(state.windowMs, 1_800_000);
  assert.deepEqual(state.allowlist, ['+15550100200', '+15550100300']);
  assert.deepEqual(state.blocklist, ['+15550100300']);
  assert.equal(guard.check({ to: '+15550100200', approved: true }).allowed, true);
  assert.equal(guard.check({ to: '+15550100300', approved: true }).code, 'blocklisted');
});
