import { readFile } from 'node:fs/promises';
import { createContactDirectory, loadContactDirectory } from './contacts.js';
import { createPersonaRegistry } from './personas.js';
import { parseLaneRouting } from './routing.js';
import { isPhone } from './telephony.js';

const defaultFaq = {
  services: 'I can answer public questions, take a message, or record a callback request.',
  availability: 'I do not have access to a calendar. I can record a callback request.',
};

export async function readConfig(env = process.env) {
  const required = key => {
    if (!env[key]?.trim()) throw new Error(`Set ${key}`);
    return env[key].trim();
  };
  const carrier = required('TELEPHONY_PROVIDER');
  const voice = required('VOICE_PROVIDER');
  if (!['twilio', 'plivo'].includes(carrier)) throw new Error('Use twilio or plivo for TELEPHONY_PROVIDER');
  if (!['elevenlabs', 'realtime', 'gemini-live', 'auto'].includes(voice)) {
    throw new Error('Use elevenlabs, gemini-live, realtime, or auto for VOICE_PROVIDER');
  }
  const origin = required('PUBLIC_BASE_URL').replace(/\/$/, '');
  const parsed = URL.parse(origin);
  if (!parsed || parsed.protocol !== 'https:' || origin !== parsed.origin || parsed.port) {
    throw new Error('PUBLIC_BASE_URL must be a canonical HTTPS origin on port 443');
  }

  const owners = new Set((env.OWNER_PHONE_NUMBERS ?? '').split(',').map(value => value.trim()).filter(Boolean));
  if (![...owners].every(isPhone)) throw new Error('OWNER_PHONE_NUMBERS must contain E.164 numbers');
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

  const faq = env.PUBLIC_FAQ_FILE
    ? JSON.parse(await readFile(env.PUBLIC_FAQ_FILE, 'utf8')) : defaultFaq;
  if (!faq || Object.getPrototypeOf(faq) !== Object.prototype || Object.keys(faq).length > 32
    || !Object.entries(faq).every(([key, value]) => /^[a-z0-9_-]{1,40}$/.test(key)
      && typeof value === 'string' && value.length > 0 && value.length <= 500)) {
    throw new Error('PUBLIC_FAQ_FILE must contain up to 32 topic-to-answer strings');
  }

  const contacts = env.CONTACTS_FILE
    ? await loadContactDirectory(env.CONTACTS_FILE)
    : createContactDirectory();

  const laneRouting = parseLaneRouting(env.LANE_ROUTING);
  const personaProfile = env.VOICE_PERSONAS_FILE ? JSON.parse(await readFile(env.VOICE_PERSONAS_FILE, 'utf8')) : {};
  const personas = createPersonaRegistry({
    personaOverrides: personaProfile.overrides,
    customPersonas: personaProfile.custom,
    laneDefaults: {
      owner: env.OWNER_PERSONA?.trim() || undefined,
      guest: env.GUEST_PERSONA?.trim() || undefined,
      external: env.EXTERNAL_PERSONA?.trim() || env.GUEST_PERSONA?.trim() || undefined,
      outbound: env.OUTBOUND_PERSONA?.trim() || undefined,
    },
    customVoiceId: env.CUSTOM_VOICE_ID?.trim() || null,
  });

  const config = {
    host: env.HOST || '127.0.0.1', port, carrier, origin, owners, faq, contacts, voice,
    secret: required('TELEPHONY_AUTH_TOKEN'), dataDir: env.DATA_DIR || './data',
    laneRouting, personas,
    geminiKey: env.GEMINI_API_KEY?.trim() || '',
    geminiModel: env.GEMINI_LIVE_MODEL?.trim() || 'gemini-2.0-flash-live-001',
    voiceKeySecondary: env.VOICE_API_KEY_SECONDARY?.trim() || '',
    ownerAgentSecondary: env.VOICE_AGENT_ID_SECONDARY?.trim() || '',
    externalDeskToolTokens: env.EXTERNAL_DESK_TOOL_TOKENS?.trim() || env.EXTERNAL_DESK_TOOL_TOKEN?.trim() || '',
  };
  if (voice === 'elevenlabs') {
    config.voiceKey = required('VOICE_API_KEY');
    config.ownerAgent = required('VOICE_AGENT_ID');
    config.guestAgent = required('VOICE_GUEST_AGENT_ID');
    if (config.ownerAgent === config.guestAgent) throw new Error('Use separate ElevenLabs agents for the two lanes');
  } else if (voice === 'gemini-live') {
    config.geminiKey = required('GEMINI_API_KEY');
    config.voiceKey = env.VOICE_API_KEY?.trim() || '';
    config.ownerAgent = env.VOICE_AGENT_ID?.trim() || '';
    config.guestAgent = env.VOICE_GUEST_AGENT_ID?.trim() || '';
  } else if (voice === 'auto') {
    config.geminiKey = env.GEMINI_API_KEY?.trim() || '';
    config.voiceKey = env.VOICE_API_KEY?.trim() || '';
    config.ownerAgent = env.VOICE_AGENT_ID?.trim() || '';
    config.guestAgent = env.VOICE_GUEST_AGENT_ID?.trim() || '';
    if (!config.geminiKey && !config.voiceKey) {
      throw new Error('Set GEMINI_API_KEY or VOICE_API_KEY when VOICE_PROVIDER=auto');
    }
    if (config.ownerAgent && config.guestAgent && config.ownerAgent === config.guestAgent) {
      throw new Error('Use separate ElevenLabs agents for the two lanes');
    }
  } else {
    if (required('LLM_PROVIDER') !== 'openai') throw new Error('The realtime adapter requires LLM_PROVIDER=openai');
    config.voiceKey = env.VOICE_API_KEY?.trim() || required('LLM_API_KEY');
    config.model = env.REALTIME_MODEL || 'gpt-realtime';
    config.realtimeVoice = env.REALTIME_VOICE || 'alloy';
  }
  return config;
}
