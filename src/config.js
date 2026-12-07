import { readFile } from 'node:fs/promises';
import { createContactDirectory, loadContactDirectory } from './contacts.js';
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
  if (!['elevenlabs', 'realtime'].includes(voice)) throw new Error('Use elevenlabs or realtime for VOICE_PROVIDER');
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

  const config = {
    host: env.HOST || '127.0.0.1', port, carrier, origin, owners, faq, contacts, voice,
    secret: required('TELEPHONY_AUTH_TOKEN'), dataDir: env.DATA_DIR || './data',
  };
  if (voice === 'elevenlabs') {
    config.voiceKey = required('VOICE_API_KEY');
    config.ownerAgent = required('VOICE_AGENT_ID');
    config.guestAgent = required('VOICE_GUEST_AGENT_ID');
    if (config.ownerAgent === config.guestAgent) throw new Error('Use separate ElevenLabs agents for the two lanes');
  } else {
    if (required('LLM_PROVIDER') !== 'openai') throw new Error('The realtime adapter requires LLM_PROVIDER=openai');
    config.voiceKey = env.VOICE_API_KEY?.trim() || required('LLM_API_KEY');
    config.model = env.REALTIME_MODEL || 'gpt-realtime';
    config.realtimeVoice = env.REALTIME_VOICE || 'alloy';
  }
  return config;
}
