import { createHmac, timingSafeEqual } from 'node:crypto';

export const isPhone = value => typeof value === 'string' && /^\+[1-9][0-9]{6,14}$/.test(value);
export const isId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
export const isAudio = value => typeof value === 'string' && value.length > 0
  && value.length <= 192 * 1024 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

export function signature(provider, secret, url, fields = {}, nonce = '') {
  const keys = Object.keys(fields).sort();
  const suffix = keys.map(key => key + fields[key]).join('');
  if (provider === 'twilio') return createHmac('sha1', secret).update(url + suffix).digest('base64');
  // Plivo's SDK inserts '?' before POST fields and '.' before the nonce.
  const endpoint = new URL(url);
  const query = [...endpoint.searchParams.entries()]
    .sort(([key, value], [otherKey, otherValue]) => key < otherKey ? -1 : key > otherKey ? 1
      : value < otherValue ? -1 : value > otherValue ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('&');
  const base = `${endpoint.protocol}//${endpoint.host}${endpoint.pathname}`;
  const signedUrl = query || suffix ? base + '?' + query : base;
  return createHmac('sha256', secret)
    .update(signedUrl + (query && suffix ? '.' : '') + suffix + '.' + nonce).digest('base64');
}

function equals(expected, received) {
  return received.length === expected.length
    && Buffer.byteLength(received) === expected.length
    && timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

export function verifySignature(provider, secret, url, headers, fields, stream = false) {
  if (provider === 'twilio') {
    const value = headers['x-twilio-signature'] ?? '';
    const variants = stream ? [url, url + '/', url.replace(/^http/, 'ws'), url.replace(/^http/, 'ws') + '/'] : [url];
    return variants.some(candidate => equals(signature(provider, secret, candidate, fields), value));
  }
  const nonce = headers['x-plivo-signature-v3-nonce'];
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce)) return false;
  const values = [headers['x-plivo-signature-v3'], headers['x-plivo-signature-ma-v3']]
    .filter(Boolean).flatMap(value => value.split(',').map(part => part.trim()));
  const variants = stream ? [url, url.replace(/^http/, 'ws')] : [url];
  return variants.some(candidate => {
    const expected = signature(provider, secret, candidate, fields, nonce);
    return values.some(value => equals(expected, value));
  });
}

export function identify(provider, fields, owners) {
  const id = fields[provider === 'twilio' ? 'CallSid' : 'CallUUID'];
  if (!isId(id)) return null;
  const caller = isPhone(fields.From) ? fields.From : null;
  const direction = fields.Direction?.toLowerCase();
  const forwarded = ['ForwardedFrom', 'Diversion', 'RedirectingNumber', 'ParentCallSid', 'ALegUUID']
    .some(field => fields[field]?.trim());
  const lane = caller && owners.has(caller) && direction === 'inbound' && !forwarded ? 'owner' : 'guest';
  return Object.freeze({ id, caller, lane });
}

export function answerXml(provider, streamUrl) {
  if (provider === 'twilio') return `<Response><Connect><Stream url="${streamUrl}"/></Connect></Response>`;
  return '<Response><Stream bidirectional="true" keepCallAlive="true" '
    + `contentType="audio/x-mulaw;rate=8000">${streamUrl}</Stream></Response>`;
}

export function streamStart(provider, message, callId) {
  const start = message.start;
  const streamId = provider === 'twilio' ? start?.streamSid : start?.streamId;
  const id = provider === 'twilio' ? start?.callSid : start?.callId;
  return id === callId && isId(streamId)
    && start.mediaFormat?.encoding === 'audio/x-mulaw' && start.mediaFormat.sampleRate === 8000
    && (provider === 'plivo' || start.mediaFormat.channels === 1) ? streamId : null;
}

export function outputAudio(provider, streamId, payload) {
  if (provider === 'twilio') return { event: 'media', streamSid: streamId, media: { payload } };
  return { event: 'playAudio', media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload } };
}

export function clearAudio(provider, streamId) {
  return provider === 'twilio' ? { event: 'clear', streamSid: streamId } : { event: 'clearAudio', streamId };
}

export function playbackMark(provider, streamId, name) {
  if (provider === 'twilio') return { event: 'mark', streamSid: streamId, mark: { name } };
  return { event: 'checkpoint', streamId, name };
}

export function playbackAckName(provider, message) {
  if (provider === 'twilio') return message.event === 'mark' ? message.mark?.name || null : null;
  return message.event === 'playedStream' ? message.name || null : null;
}

export function isClearAck(provider, message, streamId) {
  return provider === 'plivo' && message.event === 'clearedAudio' && message.streamId === streamId;
}
