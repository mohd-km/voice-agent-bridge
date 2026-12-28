import { DEFAULT_LANE_ROUTING, normalizeLane, parseLaneRouting } from './routing.js';

export const DEFAULT_COOLDOWN_MS = 60_000;
export const DEFAULT_FAILURE_THRESHOLD = 1;

function buildDefaultHealthRecord() {
  return {
    status: 'healthy',
    consecutiveFailures: 0,
    failureCount: 0,
    successCount: 0,
    lastError: null,
    lastFailureAt: null,
    lastSuccessAt: null,
    cooldownUntil: null,
  };
}

/**
 * Resolve an ordered list of eligible providers for a call lane based on
 * lane routing, configured credentials, and optional readiness map.
 */
export function resolveProviderPlan(
  lane,
  {
    laneRouting = DEFAULT_LANE_ROUTING,
    configured = null,
    readiness = {},
    envOverride = '',
  } = {},
) {
  const normalizedLane = normalizeLane(lane);
  const route = laneRouting?.[normalizedLane] || DEFAULT_LANE_ROUTING[normalizedLane] || DEFAULT_LANE_ROUTING.guest;
  let order = route.fallback ? [route.primary, route.fallback] : [route.primary];

  const override = String(envOverride || '').trim().toLowerCase();
  if (override && order.includes(override)) {
    order = [override, ...order.filter(item => item !== override)];
  }

  const eligible = [];
  const skipped = [];

  for (const provider of order) {
    if (readiness[provider]?.status === 'denied') {
      skipped.push({ provider, reason: 'denied' });
      continue;
    }
    if (configured && Object.hasOwn(configured, provider) && !configured[provider]) {
      skipped.push({ provider, reason: 'unconfigured' });
      continue;
    }
    eligible.push(provider);
  }

  return Object.freeze({
    lane: normalizedLane,
    order: Object.freeze(order),
    eligible: Object.freeze(eligible),
    skipped: Object.freeze(skipped),
  });
}

/**
 * Standalone call-startup waterfall. Tries providers in order until one connects.
 * Never retries or replays mid-conversation once a provider has connected.
 */
export async function runStartupWaterfall(providers, connectFn, { onAttempt, onFailure, signal } = {}) {
  if (!Array.isArray(providers) || providers.length === 0) {
    const err = new Error('No eligible voice providers configured for this lane');
    err.attempts = [];
    throw err;
  }
  if (typeof connectFn !== 'function') {
    throw new Error('runStartupWaterfall requires a connectFn function');
  }

  const attempts = [];
  for (const provider of providers) {
    signal?.throwIfAborted();
    if (onAttempt) onAttempt(provider);
    try {
      const result = await connectFn(provider);
      attempts.push(Object.freeze({ provider, ok: true }));
      return {
        ok: true,
        provider,
        usedFallback: attempts.length > 1,
        fallbackReason: attempts.length > 1 ? attempts[0].error : null,
        result,
        attempts: Object.freeze(attempts),
      };
    } catch (error) {
      signal?.throwIfAborted();
      const message = String(error?.message || error || 'provider startup failed');
      attempts.push(Object.freeze({ provider, ok: false, error: message }));
      if (onFailure) onFailure(provider, error);
    }
  }

  const summary = attempts.map(item => `${item.provider} (${item.error})`).join('; ');
  const err = new Error(`All voice providers failed at startup: ${summary}`);
  err.attempts = Object.freeze(attempts);
  throw err;
}

/**
 * Stateful, lane-aware provider waterfall with health and cooldown tracking.
 */
export function createProviderWaterfall({
  laneRouting = DEFAULT_LANE_ROUTING,
  configured = null,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  allowHalfOpenFallback = true,
  now = Date.now,
} = {}) {
  const routing = typeof laneRouting === 'string' ? parseLaneRouting(laneRouting) : laneRouting;
  const healthMap = new Map();

  function ensureRecord(provider) {
    if (!healthMap.has(provider)) {
      healthMap.set(provider, buildDefaultHealthRecord());
    }
    return healthMap.get(provider);
  }

  function refreshRecord(provider, currentMs) {
    const rec = ensureRecord(provider);
    if (rec.status === 'cooldown' && rec.cooldownUntil !== null && currentMs >= rec.cooldownUntil) {
      rec.status = 'healthy';
      rec.cooldownUntil = null;
      rec.consecutiveFailures = 0;
    }
    return rec;
  }

  function markSuccess(provider, currentMs = now()) {
    const rec = ensureRecord(provider);
    rec.status = 'healthy';
    rec.consecutiveFailures = 0;
    rec.successCount += 1;
    rec.lastSuccessAt = currentMs;
    rec.cooldownUntil = null;
    rec.lastError = null;
    return Object.freeze({ provider, ...rec });
  }

  function markFailure(provider, error, currentMs = now()) {
    const rec = ensureRecord(provider);
    const message = String(error?.message || error || 'provider failure');
    rec.consecutiveFailures += 1;
    rec.failureCount += 1;
    rec.lastError = message;
    rec.lastFailureAt = currentMs;

    if (rec.consecutiveFailures >= failureThreshold && cooldownMs > 0) {
      rec.status = 'cooldown';
      rec.cooldownUntil = currentMs + cooldownMs;
    } else {
      rec.status = 'degraded';
    }
    return Object.freeze({ provider, ...rec });
  }

  function markDenied(provider, reason = 'denied') {
    const rec = ensureRecord(provider);
    rec.status = 'denied';
    rec.lastError = String(reason);
    rec.cooldownUntil = null;
    return Object.freeze({ provider, ...rec });
  }

  function resolvePlan(lane, { envOverride = '', readiness = {}, now: nowOverride } = {}) {
    const currentMs = typeof nowOverride === 'number' ? nowOverride : now();
    const basePlan = resolveProviderPlan(lane, {
      laneRouting: routing,
      configured,
      readiness,
      envOverride,
    });

    const healthy = [];
    const cooling = [];
    const skipped = [...basePlan.skipped];

    for (const provider of basePlan.eligible) {
      const rec = refreshRecord(provider, currentMs);
      if (rec.status === 'denied') {
        skipped.push({ provider, reason: 'denied' });
        continue;
      }
      if (rec.status === 'cooldown' && rec.cooldownUntil !== null && currentMs < rec.cooldownUntil) {
        const remainingMs = rec.cooldownUntil - currentMs;
        cooling.push({ provider, cooldownUntil: rec.cooldownUntil, remainingMs });
        skipped.push({ provider, reason: 'cooldown', remainingMs });
        continue;
      }
      healthy.push(provider);
    }

    let halfOpenProbe = false;
    let selected = healthy;
    if (selected.length === 0 && cooling.length > 0 && allowHalfOpenFallback) {
      halfOpenProbe = true;
      selected = cooling
        .slice()
        .sort((a, b) => a.cooldownUntil - b.cooldownUntil)
        .map(item => item.provider);
    }

    return Object.freeze({
      lane: basePlan.lane,
      order: basePlan.order,
      eligible: Object.freeze(selected),
      skipped: Object.freeze(skipped),
      halfOpenProbe,
    });
  }

  async function connect(lane, connectFn, {
    envOverride = '',
    readiness = {},
    signal,
    onAttempt,
    onFailure,
    onTelemetry = () => {},
  } = {}) {
    const startedAt = now();
    const plan = resolvePlan(lane, { envOverride, readiness, now: startedAt });
    if (plan.eligible.length === 0) {
      const err = new Error(`No eligible voice providers available for lane "${plan.lane}"`);
      err.plan = plan;
      err.attempts = [];
      throw err;
    }

    try {
      const outcome = await runStartupWaterfall(
        plan.eligible,
        async provider => {
          const session = await connectFn(provider, { lane: plan.lane, halfOpenProbe: plan.halfOpenProbe });
          markSuccess(provider, now());
          return session;
        },
        {
          signal,
          onAttempt,
          onFailure: (provider, error) => {
            markFailure(provider, error, now());
            if (onFailure) onFailure(provider, error);
          },
        },
      );

      const telemetry = Object.freeze({
        type: 'provider_waterfall',
        lane: plan.lane,
        order: plan.order,
        skipped: plan.skipped,
        halfOpenProbe: plan.halfOpenProbe,
        providerUsed: outcome.provider,
        usedFallback: outcome.usedFallback,
        fallbackReason: outcome.fallbackReason,
        attempts: outcome.attempts,
        latencyMs: Math.max(0, Math.round(now() - startedAt)),
        timestamp: new Date(now()).toISOString(),
      });
      onTelemetry(telemetry);
      return { ...outcome, plan, telemetry };
    } catch (err) {
      const telemetry = Object.freeze({
        type: 'provider_waterfall_failed',
        lane: plan.lane,
        order: plan.order,
        skipped: plan.skipped,
        halfOpenProbe: plan.halfOpenProbe,
        providerUsed: null,
        usedFallback: plan.eligible.length > 1,
        fallbackReason: err.attempts?.[0]?.error || null,
        attempts: err.attempts || [],
        latencyMs: Math.max(0, Math.round(now() - startedAt)),
        timestamp: new Date(now()).toISOString(),
      });
      onTelemetry(telemetry);
      err.plan = plan;
      err.telemetry = telemetry;
      throw err;
    }
  }

  return Object.freeze({
    resolvePlan,
    connect,
    markSuccess,
    markFailure,
    markDenied,
    getHealth(provider) {
      const currentMs = now();
      if (provider) {
        return Object.freeze({ provider, ...refreshRecord(provider, currentMs) });
      }
      const snapshot = {};
      for (const key of healthMap.keys()) {
        snapshot[key] = Object.freeze({ ...refreshRecord(key, currentMs) });
      }
      return Object.freeze(snapshot);
    },
    resetHealth(provider) {
      if (provider) {
        healthMap.delete(provider);
      } else {
        healthMap.clear();
      }
    },
  });
}
