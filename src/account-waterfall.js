import { timingSafeEqual, createHash } from 'node:crypto';
import { runStartupWaterfall } from './provider-waterfall.js';

/**
 * Multi-account provider waterfall: primary ElevenLabs account, secondary ElevenLabs
 * account, then Gemini Live. Slots without credentials are skipped.
 */
export function buildAccountPlan(env = process.env) {
  const has = value => typeof value === 'string' && value.trim() !== '';
  const slots = [
    { id: 'elevenlabs-primary', provider: 'elevenlabs', apiKey: env.VOICE_API_KEY, agentId: env.VOICE_AGENT_ID },
    { id: 'elevenlabs-secondary', provider: 'elevenlabs', apiKey: env.VOICE_API_KEY_SECONDARY, agentId: env.VOICE_AGENT_ID_SECONDARY },
    { id: 'gemini-live', provider: 'gemini-live', apiKey: env.GEMINI_API_KEY, agentId: null },
  ];
  const eligible = [];
  const skipped = [];
  for (const slot of slots) {
    const ready = has(slot.apiKey) && (slot.provider === 'gemini-live' || has(slot.agentId));
    (ready ? eligible : skipped).push(ready ? slot : { id: slot.id, reason: 'unconfigured' });
  }
  return Object.freeze({ eligible: Object.freeze(eligible), skipped: Object.freeze(skipped) });
}

export async function runAccountWaterfall(plan, connect, options = {}) {
  const byId = new Map(plan.eligible.map(slot => [slot.id, slot]));
  return runStartupWaterfall([...byId.keys()], id => connect(byId.get(id)), options);
}

const digest = value => createHash('sha256').update(String(value)).digest();

/**
 * Auth for tool calls coming from an external desk. Tokens come from a comma separated
 * list so keys can rotate without downtime. Comparison is constant time.
 */
export function createDeskToolAuth(env = process.env) {
  const tokens = String(env.EXTERNAL_DESK_TOOL_TOKENS || env.EXTERNAL_DESK_TOOL_TOKEN || '')
    .split(',').map(token => token.trim()).filter(Boolean).map(digest);
  return Object.freeze({
    configured: tokens.length > 0,
    check(headers = {}) {
      if (!tokens.length) return { ok: false, code: 'not_configured' };
      const raw = headers.authorization ?? headers.Authorization ?? '';
      const match = /^Bearer\s+(.+)$/i.exec(String(raw));
      if (!match) return { ok: false, code: 'missing_token' };
      const given = digest(match[1].trim());
      return tokens.some(token => timingSafeEqual(token, given)) ? { ok: true } : { ok: false, code: 'bad_token' };
    },
  });
}
