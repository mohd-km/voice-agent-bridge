import { isSpamOrTrai140, normalizePhone } from './contacts.js';

export const DEFAULT_RATE_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_PER_NUMBER_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_SHORT_DROP_MAX_SEC = 20;

const DROPPED_OUTCOMES = new Set([
  'no_answer',
  'no answer',
  'busy',
  'declined',
  'voicemail',
  'not_dialled',
  'dial_failed',
  'retry_held',
]);

function normalizeList(items) {
  const set = new Set();
  for (const item of items || []) {
    const normalized = normalizePhone(String(item || ''));
    if (normalized) set.add(normalized);
  }
  return set;
}

/**
 * Parse quiet-hours specification from an object or string such as:
 * - "22:00-08:00@UTC"
 * - "22-8@America/New_York"
 * - "22:00-08:00" (defaults to UTC)
 */
export function parseQuietHours(spec) {
  if (!spec) return null;
  if (typeof spec === 'object' && !Array.isArray(spec)) {
    if (spec.enabled === false) return null;
    const startHour = Number(spec.startHour);
    const endHour = Number(spec.endHour);
    if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
      throw new Error('quietHours.startHour must be an integer between 0 and 23');
    }
    if (!Number.isInteger(endHour) || endHour < 0 || endHour > 23) {
      throw new Error('quietHours.endHour must be an integer between 0 and 23');
    }
    const timeZone = String(spec.timeZone || 'UTC').trim() || 'UTC';
    validateTimeZone(timeZone);
    return Object.freeze({ startHour, endHour, timeZone });
  }

  const raw = String(spec).trim();
  if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return null;

  const match = /^(\d{1,2})(?::\d{2})?\s*-\s*(\d{1,2})(?::\d{2})?(?:@([A-Za-z0-9_/+.-]+))?$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid quiet hours format "${raw}"; expected "22:00-08:00@UTC"`);
  }
  const startHour = Number(match[1]);
  const endHour = Number(match[2]);
  const timeZone = match[3] || 'UTC';
  return parseQuietHours({ startHour, endHour, timeZone });
}

function validateTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric' }).format(new Date(0));
  } catch {
    throw new Error(`Invalid quiet hours timeZone "${timeZone}"`);
  }
}

export function getHourInTimeZone(nowMs, timeZone = 'UTC') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const hourPart = parts.find(part => part.type === 'hour');
  return Number(hourPart?.value ?? new Date(nowMs).getUTCHours()) % 24;
}

export function isQuietHoursActive(quietHours, nowMs = Date.now()) {
  if (!quietHours) return { active: false, hour: null, timeZone: null };
  const timeZone = quietHours.timeZone || 'UTC';
  const hour = getHourInTimeZone(nowMs, timeZone);
  const { startHour, endHour } = quietHours;

  let active = false;
  if (startHour === endHour) {
    active = false;
  } else if (startHour < endHour) {
    active = hour >= startHour && hour < endHour;
  } else {
    // Overnight wrap-around (e.g., 22 -> 8)
    active = hour >= startHour || hour < endHour;
  }

  return Object.freeze({
    active,
    hour,
    startHour,
    endHour,
    timeZone,
  });
}

function reject(code, message, extra = {}) {
  return Object.freeze({
    allowed: false,
    code,
    reason: message,
    ...extra,
  });
}

/**
 * Create a standalone, zero-dependency outbound call guard enforcing:
 * - E.164 phone validation
 * - Fail-closed global outbound hold (with optional owner-test exception)
 * - Blocklist & optional TRAI-140 spam filtering
 * - Optional allowlist restriction
 * - Quiet-hours window guard
 * - Sliding-window rate limit & per-number cooldown
 * - Approval & dry-run gating
 */
export function createOutboundGuard({
  allowlist = [],
  blocklist = [],
  ownerNumbers = [],
  blockTrai140 = true,
  maxCallsPerWindow = 10,
  windowMs = DEFAULT_RATE_WINDOW_MS,
  perNumberCooldownMs = 0,
  shortDropCooldownMs = DEFAULT_PER_NUMBER_COOLDOWN_MS,
  shortDropMaxSec = DEFAULT_SHORT_DROP_MAX_SEC,
  quietHours = null,
  requireApproval = true,
  globalHold = false,
  holdReason = '',
  allowOwnerTestOnly = false,
  now = Date.now,
} = {}) {
  const allowedSet = normalizeList(allowlist);
  const blockedSet = normalizeList(blocklist);
  const ownerSet = normalizeList(ownerNumbers);
  const parsedQuietHours = parseQuietHours(quietHours);

  const dialHistory = [];
  const lastByNumber = new Map();
  let holdState = {
    active: Boolean(globalHold),
    reason: String(holdReason || '').trim(),
    allowOwnerTestOnly: Boolean(allowOwnerTestOnly),
  };

  function pruneWindow(currentMs) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) return;
    const cutoff = currentMs - windowMs;
    while (dialHistory.length > 0 && dialHistory[0].at <= cutoff) {
      dialHistory.shift();
    }
  }

  function check({
    to = '',
    approved = false,
    approvalId = null,
    dryRun = false,
    force = false,
    ownerTest = false,
    bypassQuietHours = false,
    now: nowOverride,
  } = {}) {
    const currentMs = typeof nowOverride === 'number' ? nowOverride : now();
    const normalizedTo = normalizePhone(String(to || ''));
    const isDryRun = Boolean(dryRun);

    if (!normalizedTo) {
      return reject('invalid_number', 'Destination must be a valid E.164 phone number.', {
        dryRun: isDryRun,
      });
    }

    const isOwnerTarget = ownerSet.has(normalizedTo);

    // 1. Fail-closed global outbound hold (force cannot bypass)
    if (holdState.active) {
      const ownerAllowed = holdState.allowOwnerTestOnly && ownerTest === true && isOwnerTarget;
      if (!ownerAllowed) {
        const note = holdState.reason ? ` (${holdState.reason})` : '';
        return reject('global_hold', `Global outbound hold is active${note}.`, {
          dryRun: isDryRun,
          to: normalizedTo,
        });
      }
    }

    // 2. Blocklist and spam check (always takes precedence over allowlist)
    if (blockedSet.has(normalizedTo)) {
      return reject('blocklisted', `Destination ${normalizedTo} is on the outbound blocklist.`, {
        dryRun: isDryRun,
        to: normalizedTo,
      });
    }
    if (blockTrai140 && isSpamOrTrai140(normalizedTo) === 'trai_140') {
      return reject('spam_blocked', `Destination ${normalizedTo} matched telemarketer prefix filter.`, {
        dryRun: isDryRun,
        to: normalizedTo,
      });
    }

    // 3. Allowlist check (enforced when allowlist is non-empty)
    if (allowedSet.size > 0 && !allowedSet.has(normalizedTo)) {
      return reject('not_allowlisted', `Destination ${normalizedTo} is not on the outbound allowlist.`, {
        dryRun: isDryRun,
        to: normalizedTo,
      });
    }

    // 4. Quiet-hours check
    const quietStatus = isQuietHoursActive(parsedQuietHours, currentMs);
    if (quietStatus.active && !bypassQuietHours) {
      return reject(
        'quiet_hours',
        `Outbound calls are paused during quiet hours (${quietStatus.startHour}:00-${quietStatus.endHour}:00 ${quietStatus.timeZone}).`,
        {
          dryRun: isDryRun,
          to: normalizedTo,
          quietHours: quietStatus,
        },
      );
    }

    // 5. Sliding-window rate limit
    pruneWindow(currentMs);
    const hasWindowLimit = Number.isFinite(maxCallsPerWindow) && maxCallsPerWindow > 0;
    const usedInWindow = dialHistory.length;
    const remainingInWindow = hasWindowLimit
      ? Math.max(0, maxCallsPerWindow - usedInWindow)
      : Infinity;

    if (hasWindowLimit && usedInWindow >= maxCallsPerWindow && !force) {
      const oldestAt = dialHistory[0]?.at ?? currentMs;
      const retryAfterMs = Math.max(1000, oldestAt + windowMs - currentMs);
      return reject(
        'rate_limited',
        `Outbound rate limit reached (${usedInWindow}/${maxCallsPerWindow} calls in window).`,
        {
          dryRun: isDryRun,
          to: normalizedTo,
          remainingInWindow: 0,
          retryAfterMs,
        },
      );
    }

    // 6. Per-number cooldown (unless owner target or forced)
    const prior = lastByNumber.get(normalizedTo);
    if (prior && !isOwnerTarget && !force) {
      const cooldownMs = prior.dropped ? shortDropCooldownMs : perNumberCooldownMs;
      if (cooldownMs > 0) {
        const elapsedMs = Math.max(0, currentMs - prior.at);
        if (elapsedMs < cooldownMs) {
          const retryAfterMs = cooldownMs - elapsedMs;
          return reject(
            'number_cooldown',
            `Per-number cooldown active for ${normalizedTo}; wait ${Math.ceil(retryAfterMs / 60_000)} min.`,
            {
              dryRun: isDryRun,
              to: normalizedTo,
              remainingInWindow,
              retryAfterMs,
              lastOutcome: prior.outcome,
            },
          );
        }
      }
    }

    // 7. Approval check (dry-run evaluates policy without requiring live approval)
    if (requireApproval && !approved && !isDryRun) {
      return reject('approval_required', 'Outbound call requires explicit approval before dialing.', {
        dryRun: false,
        to: normalizedTo,
        remainingInWindow,
      });
    }

    return Object.freeze({
      allowed: true,
      code: isDryRun ? 'dry_run_ok' : 'ok',
      reason: isDryRun ? 'Dry-run policy checks passed (no call placed).' : 'Outbound call permitted.',
      dryRun: isDryRun,
      approved: Boolean(approved),
      approvalId: approvalId ? String(approvalId) : null,
      to: normalizedTo,
      remainingInWindow: hasWindowLimit ? remainingInWindow : null,
      forced: Boolean(force),
    });
  }

  function recordDial({
    to = '',
    outcome = 'completed',
    durationSec = null,
    jobId = null,
    at,
  } = {}) {
    const normalizedTo = normalizePhone(String(to || ''));
    if (!normalizedTo) {
      throw new Error('Cannot record dial for invalid E.164 phone number');
    }
    const timestamp = typeof at === 'number' ? at : now();
    pruneWindow(timestamp);

    const normOutcome = String(outcome || 'completed').toLowerCase();
    const isShortDrop = (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec < shortDropMaxSec)
      || DROPPED_OUTCOMES.has(normOutcome);

    const entry = Object.freeze({
      to: normalizedTo,
      at: timestamp,
      outcome: normOutcome,
      durationSec: typeof durationSec === 'number' ? durationSec : null,
      dropped: isShortDrop,
      jobId: jobId ? String(jobId) : null,
    });
    dialHistory.push(entry);
    lastByNumber.set(normalizedTo, entry);
    return entry;
  }

  function authorizeAndRecord(request = {}) {
    const verdict = check(request);
    if (!verdict.allowed || verdict.dryRun) return verdict;
    const timestamp = typeof request.now === 'number' ? request.now : now();
    const entry = recordDial({
      to: verdict.to,
      outcome: request.outcome || 'dialled',
      durationSec: request.durationSec ?? null,
      jobId: request.jobId || null,
      at: timestamp,
    });
    const hasWindowLimit = Number.isFinite(maxCallsPerWindow) && maxCallsPerWindow > 0;
    return Object.freeze({
      ...verdict,
      recorded: entry,
      remainingInWindow: hasWindowLimit ? Math.max(0, maxCallsPerWindow - dialHistory.length) : null,
    });
  }

  return Object.freeze({
    check,
    recordDial,
    authorizeAndRecord,
    setHold(active, reason = '', { ownerTestOnly = holdState.allowOwnerTestOnly } = {}) {
      holdState = {
        active: Boolean(active),
        reason: String(reason || '').trim(),
        allowOwnerTestOnly: Boolean(ownerTestOnly),
      };
      return { ...holdState };
    },
    getState() {
      const currentMs = now();
      pruneWindow(currentMs);
      return Object.freeze({
        hold: { ...holdState },
        allowlist: [...allowedSet],
        blocklist: [...blockedSet],
        usedInWindow: dialHistory.length,
        maxCallsPerWindow,
        windowMs,
        quietHours: parsedQuietHours,
      });
    },
    reset() {
      dialHistory.length = 0;
      lastByNumber.clear();
    },
  });
}

function splitCsvPhones(raw) {
  return String(raw || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

export function createOutboundGuardFromEnv(env = process.env, overrides = {}) {
  const rateLimit = env.OUTBOUND_RATE_LIMIT !== undefined && env.OUTBOUND_RATE_LIMIT !== ''
    ? Number(env.OUTBOUND_RATE_LIMIT)
    : 10;
  const windowSec = env.OUTBOUND_RATE_WINDOW_SEC !== undefined && env.OUTBOUND_RATE_WINDOW_SEC !== ''
    ? Number(env.OUTBOUND_RATE_WINDOW_SEC)
    : 3600;
  const cooldownSec = env.OUTBOUND_COOLDOWN_SEC !== undefined && env.OUTBOUND_COOLDOWN_SEC !== ''
    ? Number(env.OUTBOUND_COOLDOWN_SEC)
    : 0;

  if (!Number.isFinite(rateLimit) || rateLimit < 0) {
    throw new Error('OUTBOUND_RATE_LIMIT must be a non-negative number');
  }
  if (!Number.isFinite(windowSec) || windowSec < 1) {
    throw new Error('OUTBOUND_RATE_WINDOW_SEC must be a positive number');
  }
  if (!Number.isFinite(cooldownSec) || cooldownSec < 0) {
    throw new Error('OUTBOUND_COOLDOWN_SEC must be a non-negative number');
  }

  return createOutboundGuard({
    allowlist: splitCsvPhones(env.OUTBOUND_ALLOWLIST),
    blocklist: splitCsvPhones(env.OUTBOUND_BLOCKLIST),
    ownerNumbers: splitCsvPhones(env.OWNER_PHONE_NUMBERS),
    maxCallsPerWindow: rateLimit,
    windowMs: windowSec * 1000,
    perNumberCooldownMs: cooldownSec * 1000,
    quietHours: env.OUTBOUND_QUIET_HOURS ? parseQuietHours(env.OUTBOUND_QUIET_HOURS) : null,
    requireApproval: env.OUTBOUND_REQUIRE_APPROVAL !== 'false',
    ...overrides,
  });
}
