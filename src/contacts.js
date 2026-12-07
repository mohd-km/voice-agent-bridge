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
