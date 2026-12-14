import { readFile } from 'node:fs/promises';
import { isPhone } from './telephony.js';

const MAX_CONTACTS = 500;

export function sanitizeField(value, maxLen = 60) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>{}\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\s().-]/g, '');
  return isPhone(cleaned) ? cleaned : null;
}

export function createContactDirectory(entries = []) {
  if (!Array.isArray(entries) || entries.length > MAX_CONTACTS) {
    throw new Error(`CONTACTS_FILE must contain at most ${MAX_CONTACTS} contact entries`);
  }
  const byNumber = new Map();
  let count = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each contact entry must be an object');
    }
    const name = sanitizeField(entry.name, 60);
    if (!name) throw new Error('Each contact entry must include a name');

    const rawNumbers = [entry.phone, ...(Array.isArray(entry.phones) ? entry.phones : [])]
      .filter(value => value !== undefined && value !== null);
    if (!rawNumbers.length) throw new Error(`Contact "${name}" must include a phone or phones array`);

    const contact = Object.freeze({
      name,
      ...(sanitizeField(entry.company, 60) && { company: sanitizeField(entry.company, 60) }),
      ...(sanitizeField(entry.role, 60) && { role: sanitizeField(entry.role, 60) }),
      ...(sanitizeField(entry.relation, 40) && { relation: sanitizeField(entry.relation, 40) }),
    });

    for (const raw of rawNumbers) {
      const key = normalizePhone(raw);
      if (!key) throw new Error(`Invalid E.164 phone number for contact "${name}"`);
      if (!byNumber.has(key)) {
        byNumber.set(key, contact);
      } else {
        const prior = byNumber.get(key);
        // Refuse to guess when two different contacts share one number.
        if (!prior || prior.name.toLowerCase() !== contact.name.toLowerCase()) {
          byNumber.set(key, null);
        }
      }
    }
    count += 1;
  }

  return Object.freeze({
    size: count,
    lookup(rawPhone) {
      const key = normalizePhone(rawPhone);
      if (!key) return null;
      return byNumber.get(key) ?? null;
    },
  });
}

export async function loadContactDirectory(filePath) {
  const parsed = JSON.parse(await readFile(filePath, 'utf8'));
  const entries = Array.isArray(parsed) ? parsed : parsed?.contacts;
  if (!Array.isArray(entries)) {
    throw new Error('CONTACTS_FILE must be a JSON array or an object with a contacts array');
  }
  return createContactDirectory(entries);
}

const SENSITIVE_RE = /\b(?:otp|cvv|pin|password|passphrase|aadhaar|pan|passport|upi|ifsc|account\s*no)\b[^.,;\n]*/gi;

export function sanitizeText(value, maxLen = 220) {
  if (typeof value !== 'string') return '';
  return value
    .replace(SENSITIVE_RE, '[redacted]')
    .replace(/\b\d{6,}\b/g, '[digits]')
    .replace(/[a-z0-9._-]+@(?:[a-z]*bank|upi|ybl|ibl|axl|okaxis|okhdfcbank|okicici|oksbi|yescred)\b/gi, '[upi]')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isSpamOrTrai140(raw, blocklist = []) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return false;
  if (/^(?:91|0)?140\d{7}$/.test(digits)) return 'trai_140';
  const norm = normalizePhone(String(raw || ''));
  if (norm && Array.isArray(blocklist) && blocklist.some((n) => normalizePhone(String(n || '')) === norm)) {
    return 'spam_list';
  }
  return false;
}

/**
 * Unified per-contact chronological timeline combining prior calls and 1:1 WhatsApp messages,
 * with automatic sensitive-field redaction before prompt injection.
 */
export function createCallerMemory({ maxEventsPerContact = 12 } = {}) {
  const timelines = new Map();

  function record(rawPhone, { channel, direction = 'inbound', summary, at = new Date().toISOString() } = {}) {
    const key = normalizePhone(rawPhone);
    if (!key) throw new Error('Valid E.164 phone number required');
    if (!['call', 'whatsapp'].includes(channel)) throw new Error('channel must be "call" or "whatsapp"');
    const clean = sanitizeText(summary, 220);
    if (!clean) return null;
    const list = timelines.get(key) || [];
    const entry = { channel, direction, summary: clean, at: new Date(at).toISOString() };
    list.push(entry);
    list.sort((a, b) => a.at.localeCompare(b.at));
    if (list.length > maxEventsPerContact) list.splice(0, list.length - maxEventsPerContact);
    timelines.set(key, list);
    return entry;
  }

  function getTimeline(rawPhone, limit = 6) {
    const key = normalizePhone(rawPhone);
    if (!key) return [];
    return (timelines.get(key) || []).slice(-limit);
  }

  function formatContextPacket(rawPhone, contact = null, limit = 6) {
    const events = getTimeline(rawPhone, limit);
    const header = contact?.name
      ? `Caller: ${contact.name}${contact.company ? ` (${contact.company})` : ''}`
      : 'Caller: unknown';
    if (!events.length) return header;
    const lines = events.map((e) => `- [${e.at.slice(0, 16)} ${e.channel}/${e.direction}] ${e.summary}`);
    return `${header}\nRecent timeline:\n${lines.join('\n')}`;
  }

  return Object.freeze({ record, getTimeline, formatContextPacket });
}
