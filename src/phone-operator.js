// Audio-only phone operator primitives. Every backend is injected, so nothing here
// touches a network, a file path or an account on its own.

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const spoken = value => clean(value)
  .replace(/https?:\/\/\S+/g, 'the link on your screen')
  .replace(/[`*_#>|]/g, '')
  .slice(0, 400);

const fail = (code, message) => ({ ok: false, code, message });

/** Run controls: steer_run, xray_run and diff_summary return short, speech-ready text. */
export function createRunControls({ steer, inspect, diff } = {}) {
  const needRun = runId => (typeof runId === 'string' && /^[\w.:-]{1,64}$/.test(runId) ? null
    : fail('invalid_run', 'I need a valid run identifier.'));
  async function guarded(fn, ...args) {
    try { return await fn(...args); } catch { return fail('backend', 'That run is not reachable right now.'); }
  }
  return Object.freeze({
    async steer_run({ runId, instruction } = {}) {
      const bad = needRun(runId); if (bad) return bad;
      const text = clean(instruction);
      if (!text || text.length > 500) return fail('invalid_instruction', 'Give me one short instruction to pass on.');
      if (typeof steer !== 'function') return fail('unavailable', 'Steering is not connected.');
      const result = await guarded(steer, runId, text);
      return result?.ok === false ? result : { ok: true, speech: 'Passed that to the run.' };
    },
    async xray_run({ runId } = {}) {
      const bad = needRun(runId); if (bad) return bad;
      if (typeof inspect !== 'function') return fail('unavailable', 'Run inspection is not connected.');
      const info = await guarded(inspect, runId);
      if (info?.ok === false) return info;
      const steps = Array.isArray(info?.steps) ? info.steps : [];
      const done = steps.filter(step => step.status === 'done').length;
      const current = steps.find(step => step.status === 'running');
      const parts = [`${done} of ${steps.length} steps done`];
      if (current) parts.push(`now on ${spoken(current.name)}`);
      if (info?.blocked) parts.push(`blocked on ${spoken(info.blocked)}`);
      return { ok: true, speech: `${parts.join(', ')}.` };
    },
    async diff_summary({ runId } = {}) {
      const bad = needRun(runId); if (bad) return bad;
      if (typeof diff !== 'function') return fail('unavailable', 'Change summaries are not connected.');
      const info = await guarded(diff, runId);
      if (info?.ok === false) return info;
      const files = Array.isArray(info?.files) ? info.files : [];
      if (!files.length) return { ok: true, speech: 'No files changed yet.' };
      const added = files.reduce((sum, file) => sum + (Number(file.added) || 0), 0);
      const removed = files.reduce((sum, file) => sum + (Number(file.removed) || 0), 0);
      const names = files.slice(0, 3).map(file => spoken(String(file.path).split('/').pop())).join(', ');
      return { ok: true, speech: `${files.length} files changed, ${added} lines added and ${removed} removed. Mostly ${names}.` };
    },
  });
}

export const DEFAULT_LOOKUP_TOPICS = Object.freeze({
  hours: { keywords: ['hours', 'open', 'opening', 'closing'], answer: 'Set your opening hours in the lookup table.' },
  location: { keywords: ['where', 'address', 'location', 'directions'], answer: 'Set your address in the lookup table.' },
  pricing: { keywords: ['price', 'pricing', 'cost', 'charge', 'fee'], answer: 'Pricing depends on the request. I can take details for a quote.' },
  booking: { keywords: ['book', 'booking', 'appointment', 'schedule'], answer: 'I can record a booking request and pass it on.' },
  contact: { keywords: ['email', 'contact', 'reach'], answer: 'I can take a message and pass it on.' },
  callback: { keywords: ['callback', 'call back', 'ring back'], answer: 'I can record a callback request for you.' },
  languages: { keywords: ['language', 'languages', 'speak'], answer: 'I can speak English and any language you configure.' },
  privacy: { keywords: ['privacy', 'recorded', 'recording', 'data'], answer: 'This call is handled by an assistant and a written note is kept.' },
  identity: { keywords: ['who', 'assistant', 'robot', 'human'], answer: 'I am an AI assistant that takes calls on the owner\'s behalf.' },
  help: { keywords: ['help', 'options', 'can you'], answer: 'I can answer common questions, take a message or record a callback.' },
});

/** Ten local topics answered with no model call. Override any answer or keyword list. */
export function createQuickLookup(overrides = {}) {
  const topics = { ...DEFAULT_LOOKUP_TOPICS };
  for (const [key, value] of Object.entries(overrides || {})) {
    topics[key] = { ...(topics[key] || { keywords: [] }), ...value };
  }
  return Object.freeze({
    topics: Object.freeze(Object.keys(topics)),
    lookup(question) {
      const text = ` ${clean(question).toLowerCase().replace(/[^a-z0-9' ]/g, ' ')} `;
      let best = null;
      for (const [topic, def] of Object.entries(topics)) {
        const score = def.keywords.filter(word => text.includes(` ${word} `)).length;
        if (score > (best?.score ?? 0)) best = { topic, score, answer: def.answer };
      }
      return best ? { ok: true, topic: best.topic, speech: best.answer } : { ok: false, code: 'no_match' };
    },
  });
}

/** Shared pre-LLM shortcuts: goodbye, repeat, hold and local quick lookups. */
export function createShortcuts({ quickLookup = createQuickLookup(), lastSpoken = () => '' } = {}) {
  return Object.freeze({
    match(utterance) {
      const text = clean(utterance).toLowerCase().replace(/[^a-z' ]/g, '');
      if (!text) return null;
      if (/^(bye|goodbye|that is all|thats all|thank you bye|hang up)\b/.test(text)) {
        return { kind: 'hangup', speech: 'Goodbye.' };
      }
      if (/\b(say that again|repeat that|come again|pardon)\b/.test(text)) {
        const prior = lastSpoken();
        return prior ? { kind: 'repeat', speech: prior } : null;
      }
      if (/^(hold on|one moment|wait a (second|moment))\b/.test(text)) return { kind: 'hold', speech: '' };
      if (text.split(' ').length <= 8) {
        const hit = quickLookup.lookup(text);
        if (hit.ok) return { kind: 'lookup', topic: hit.topic, speech: hit.speech };
      }
      return null;
    },
  });
}

export const DEFAULT_HANGUP_FLOOR_MS = 2800;

export function buildHangupTwiml(speech = '') {
  const safe = clean(speech).replace(/[<>&]/g, '');
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${safe ? `<Say>${safe}</Say>` : ''}<Hangup/></Response>`;
}

/**
 * Hang up only after the closing audio has had time to play. The floor is the minimum
 * time between the start of the closing audio and the REST teardown.
 */
export function createHangupController({
  teardown, floorMs = DEFAULT_HANGUP_FLOOR_MS, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (typeof teardown !== 'function') throw new Error('teardown function is required');
  let pending = null;
  return Object.freeze({
    request({ audioStartedAt = now(), audioDurationMs = 0 } = {}) {
      if (pending) return pending;
      pending = (async () => {
        const wait = Math.max(floorMs, Number(audioDurationMs) || 0) - (now() - audioStartedAt);
        if (wait > 0) await sleep(wait);
        await teardown();
        return { ok: true, waitedMs: Math.max(0, wait) };
      })();
      return pending;
    },
  });
}

/**
 * Background task whispers. Deduplicated, spoken on an interval, paused while the brain is
 * busy and deferred while audio is still playing.
 */
export function createTaskWhispers({
  speak, isBrainBusy = () => false, isPlaybackBusy = () => false, intervalMs = 5000,
  setTimer = setInterval, clearTimer = clearInterval,
} = {}) {
  if (typeof speak !== 'function') throw new Error('speak function is required');
  const queue = [];
  const seen = new Set();
  let timer = null;
  const key = text => clean(text).toLowerCase();
  const api = {
    add(text) {
      const k = key(text);
      if (!k || seen.has(k)) return false;
      seen.add(k); queue.push(clean(text));
      return true;
    },
    tick() {
      if (!queue.length || isBrainBusy() || isPlaybackBusy()) return false;
      speak(queue.shift());
      return true;
    },
    start() { if (!timer) timer = setTimer(() => api.tick(), intervalMs); },
    stop() { if (timer) { clearTimer(timer); timer = null; } },
    get pending() { return queue.length; },
  };
  return Object.freeze(api);
}
