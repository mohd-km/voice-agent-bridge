export const VALID_PROVIDERS = Object.freeze(['gemini-live', 'elevenlabs', 'realtime']);
export const VALID_LANES = Object.freeze(['owner', 'guest', 'external', 'outbound']);

export const DEFAULT_LANE_ROUTING = Object.freeze({
  owner: Object.freeze({ primary: 'gemini-live', fallback: 'elevenlabs' }),
  guest: Object.freeze({ primary: 'elevenlabs', fallback: 'gemini-live' }),
  external: Object.freeze({ primary: 'elevenlabs', fallback: 'gemini-live' }),
  outbound: Object.freeze({ primary: 'elevenlabs', fallback: 'gemini-live' }),
});

const LANE_ALIASES = Object.freeze({
  owner: 'owner',
  private: 'owner',
  guest: 'guest',
  public: 'guest',
  external: 'external',
  outbound: 'outbound',
});

export function normalizeLane(lane) {
  const key = String(lane || '').trim().toLowerCase();
  return LANE_ALIASES[key] || 'guest';
}

function validateProvider(provider, label) {
  const value = String(provider || '').trim().toLowerCase();
  if (!VALID_PROVIDERS.includes(value)) {
    throw new Error(`Invalid provider "${provider}" for ${label}; use ${VALID_PROVIDERS.join(', ')}`);
  }
  return value;
}

function normalizeRouteEntry(lane, entry) {
  if (Array.isArray(entry)) {
    if (entry.length < 1 || entry.length > 2) {
      throw new Error(`LANE_ROUTING for ${lane} must specify 1 or 2 providers`);
    }
    const primary = validateProvider(entry[0], `${lane}.primary`);
    const fallback = entry[1] ? validateProvider(entry[1], `${lane}.fallback`) : null;
    if (fallback && fallback === primary) {
      throw new Error(`LANE_ROUTING for ${lane} cannot use the same provider for primary and fallback`);
    }
    return Object.freeze({ primary, fallback });
  }

  if (entry && typeof entry === 'object') {
    const primary = validateProvider(entry.primary, `${lane}.primary`);
    const fallback = entry.fallback ? validateProvider(entry.fallback, `${lane}.fallback`) : null;
    if (fallback && fallback === primary) {
      throw new Error(`LANE_ROUTING for ${lane} cannot use the same provider for primary and fallback`);
    }
    return Object.freeze({ primary, fallback });
  }

  if (typeof entry === 'string' && entry.trim()) {
    const parts = entry.split('>').map(part => part.trim()).filter(Boolean);
    return normalizeRouteEntry(lane, parts);
  }

  throw new Error(`Invalid LANE_ROUTING entry for ${lane}`);
}

/**
 * Parse LANE_ROUTING from JSON or compact string:
 *   "owner=gemini-live>elevenlabs,guest=elevenlabs>gemini-live,outbound=elevenlabs>gemini-live"
 */
export function parseLaneRouting(raw) {
  const merged = {
    owner: DEFAULT_LANE_ROUTING.owner,
    guest: DEFAULT_LANE_ROUTING.guest,
    external: DEFAULT_LANE_ROUTING.external,
    outbound: DEFAULT_LANE_ROUTING.outbound,
  };

  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return Object.freeze(merged);
  }

  let entries;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error('LANE_ROUTING JSON is malformed');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('LANE_ROUTING JSON must be an object');
      }
      entries = Object.entries(parsed);
    } else {
      entries = trimmed.split(',').map(pair => {
        const idx = pair.indexOf('=');
        if (idx <= 0) throw new Error(`Invalid LANE_ROUTING segment "${pair.trim()}"`);
        return [pair.slice(0, idx).trim(), pair.slice(idx + 1).trim()];
      });
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    entries = Object.entries(raw);
  } else {
    throw new Error('LANE_ROUTING must be a string or object');
  }

  for (const [rawLane, spec] of entries) {
    const lane = rawLane.trim().toLowerCase();
    if (!VALID_LANES.includes(lane)) {
      throw new Error(`Unknown lane "${rawLane}" in LANE_ROUTING; use ${VALID_LANES.join(', ')}`);
    }
    merged[lane] = normalizeRouteEntry(lane, spec);
  }

  return Object.freeze(merged);
}

export function resolveLaneRoute(lane, laneRouting = DEFAULT_LANE_ROUTING) {
  const normalized = normalizeLane(lane);
  const route = laneRouting?.[normalized] || DEFAULT_LANE_ROUTING[normalized] || DEFAULT_LANE_ROUTING.guest;
  const chain = route.fallback ? [route.primary, route.fallback] : [route.primary];
  return Object.freeze({
    lane: normalized,
    primary: route.primary,
    fallback: route.fallback ?? null,
    chain: Object.freeze(chain),
  });
}

export async function connectWithFailover({
  lane,
  laneRouting = DEFAULT_LANE_ROUTING,
  connectors,
  onTelemetry = () => {},
  now = Date.now,
}) {
  if (!connectors || typeof connectors !== 'object') {
    throw new Error('connectWithFailover requires a connectors map');
  }
  const route = resolveLaneRoute(lane, laneRouting);
  const attempts = [];
  const startedAt = now();

  for (let i = 0; i < route.chain.length; i += 1) {
    const provider = route.chain[i];
    const connector = connectors[provider];
    const attemptStart = now();

    if (typeof connector !== 'function') {
      attempts.push({
        provider,
        role: i === 0 ? 'primary' : 'fallback',
        ok: false,
        error: `No connector registered for ${provider}`,
        latencyMs: Math.max(0, Math.round(now() - attemptStart)),
      });
      continue;
    }

    try {
      const session = await connector({ provider, lane: route.lane, attempt: i + 1 });
      const latencyMs = Math.max(0, Math.round(now() - attemptStart));
      attempts.push({
        provider,
        role: i === 0 ? 'primary' : 'fallback',
        ok: true,
        error: null,
        latencyMs,
      });

      const usedFallback = i > 0;
      const fallbackReason = usedFallback ? attempts[0]?.error || 'primary_failed' : null;
      const telemetry = Object.freeze({
        type: 'provider_route',
        lane: route.lane,
        primary: route.primary,
        fallback: route.fallback,
        providerUsed: provider,
        usedFallback,
        fallbackReason,
        attempts: Object.freeze(attempts.map(item => Object.freeze({ ...item }))),
        totalLatencyMs: Math.max(0, Math.round(now() - startedAt)),
        timestamp: new Date(now()).toISOString(),
      });
      onTelemetry(telemetry);

      return {
        provider,
        usedFallback,
        fallbackReason,
        attempts: telemetry.attempts,
        telemetry,
        session,
      };
    } catch (err) {
      attempts.push({
        provider,
        role: i === 0 ? 'primary' : 'fallback',
        ok: false,
        error: err?.message || String(err),
        latencyMs: Math.max(0, Math.round(now() - attemptStart)),
      });
    }
  }

  const telemetry = Object.freeze({
    type: 'provider_route_failed',
    lane: route.lane,
    primary: route.primary,
    fallback: route.fallback,
    providerUsed: null,
    usedFallback: route.chain.length > 1,
    fallbackReason: attempts[0]?.error || 'primary_failed',
    attempts: Object.freeze(attempts.map(item => Object.freeze({ ...item }))),
    totalLatencyMs: Math.max(0, Math.round(now() - startedAt)),
    timestamp: new Date(now()).toISOString(),
  });
  onTelemetry(telemetry);

  const summary = attempts.map(item => `${item.provider}: ${item.error}`).join('; ');
  const error = new Error(`All providers failed for lane "${route.lane}" (${summary})`);
  error.telemetry = telemetry;
  throw error;
}
