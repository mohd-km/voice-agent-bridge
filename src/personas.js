import { normalizeLane } from './routing.js';

export const STOCK_PERSONAS = Object.freeze({
  'executive-assistant': Object.freeze({
    id: 'executive-assistant',
    label: 'Executive Assistant',
    tone: 'concise, calm, result-first',
    defaultLanes: Object.freeze(['owner']),
    requiresVoiceClone: false,
    voices: Object.freeze({
      'gemini-live': 'Aoede',
      elevenlabs: '21m00Tcm4TlvDq8ikWAM',
      realtime: 'alloy',
    }),
    promptStyle: 'Lead with the confirmed result in one short, calm sentence. Keep updates direct and action-oriented.',
  }),
  'calm-receptionist': Object.freeze({
    id: 'calm-receptionist',
    label: 'Calm Receptionist',
    tone: 'warm, measured, polite, boundary-clear',
    defaultLanes: Object.freeze(['guest', 'external']),
    requiresVoiceClone: false,
    voices: Object.freeze({
      'gemini-live': 'Kore',
      elevenlabs: 'EXAVITQu4vr4xnSDxMaL',
      realtime: 'shimmer',
    }),
    promptStyle: 'Greet callers warmly, screen requests clearly, and keep private information strictly off-limits.',
  }),
  'direct-coordinator': Object.freeze({
    id: 'direct-coordinator',
    label: 'Direct Coordinator',
    tone: 'focused, crisp, goal-driven',
    defaultLanes: Object.freeze(['outbound']),
    requiresVoiceClone: false,
    voices: Object.freeze({
      'gemini-live': 'Charon',
      elevenlabs: 'pNInz6obpgDQGcFmaJgB',
      realtime: 'echo',
    }),
    promptStyle: 'State the call purpose clearly, gather exact times or confirmations, and never make unauthorized commitments.',
  }),
});

export const DEFAULT_LANE_PERSONAS = Object.freeze({
  owner: 'executive-assistant',
  guest: 'calm-receptionist',
  external: 'calm-receptionist',
  outbound: 'direct-coordinator',
});

export function createPersonaRegistry({
  laneDefaults = {},
  personaOverrides = {},
  customPersonas = {},
  customVoiceId = null,
} = {}) {
  const personas = new Map();

  for (const [id, base] of Object.entries(STOCK_PERSONAS)) {
    const override = personaOverrides[id] || {};
    const mergedVoices = Object.freeze({
      ...base.voices,
      ...(override.voices && typeof override.voices === 'object' ? override.voices : {}),
    });
    personas.set(id, Object.freeze({
      ...base,
      tone: typeof override.tone === 'string' && override.tone.trim() ? override.tone.trim() : base.tone,
      promptStyle: typeof override.promptStyle === 'string' && override.promptStyle.trim()
        ? override.promptStyle.trim()
        : base.promptStyle,
      voices: mergedVoices,
    }));
  }

  for (const [id, row] of Object.entries(customPersonas)) {
    const base = personas.get(row?.base);
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(id) || personas.has(id) || !base) {
      throw new Error(`Invalid custom persona "${id}"`);
    }
    personas.set(id, Object.freeze({
      ...base, id, label: row.label?.trim() || id, defaultLanes: Object.freeze([]),
      tone: row.tone?.trim() || base.tone, promptStyle: row.promptStyle?.trim() || base.promptStyle,
      voices: Object.freeze({ ...base.voices, ...row.voices }),
    }));
  }

  const resolvedLaneDefaults = { ...DEFAULT_LANE_PERSONAS };
  for (const [rawLane, personaId] of Object.entries(laneDefaults)) {
    if (!personaId) continue;
    const lane = normalizeLane(rawLane);
    if (!personas.has(personaId)) {
      throw new Error(`Unknown persona "${personaId}" for lane "${lane}"`);
    }
    resolvedLaneDefaults[lane] = personaId;
  }

  const defaultCustomVoice = typeof customVoiceId === 'string' && customVoiceId.trim()
    ? customVoiceId.trim()
    : null;

  return {
    list() {
      return [...personas.values()];
    },
    get(id) {
      return personas.get(id) || null;
    },
    laneDefaults() {
      return Object.freeze({ ...resolvedLaneDefaults });
    },
    resolve({ lane = 'guest', personaId = null, provider = 'elevenlabs', customVoiceId: callCustomVoice = null } = {}) {
      const normalizedLane = normalizeLane(lane);
      const selectedId = personaId && personas.has(personaId)
        ? personaId
        : resolvedLaneDefaults[normalizedLane] || 'calm-receptionist';
      const persona = personas.get(selectedId);
      const overrideVoice = (typeof callCustomVoice === 'string' && callCustomVoice.trim())
        ? callCustomVoice.trim()
        : defaultCustomVoice;
      const stockVoice = persona.voices[provider] || persona.voices.elevenlabs;
      const voiceId = overrideVoice || stockVoice;

      return Object.freeze({
        id: persona.id,
        label: persona.label,
        tone: persona.tone,
        promptStyle: persona.promptStyle,
        lane: normalizedLane,
        provider,
        voiceId,
        stockVoiceId: stockVoice,
        isCustomVoice: Boolean(overrideVoice),
        requiresVoiceClone: false,
      });
    },
  };
}
