import { randomBytes } from 'node:crypto';
import { normalizePhone } from './contacts.js';
import { normalizeLane } from './routing.js';

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{24C2}-\u{1F251}\uFE0F]/gu;

const ACRONYMS = [
  'IFSC', 'HTTP', 'HTTPS', 'JSON', 'HTML', 'SAAS', 'ACL', 'OTP', 'URL', 'IST',
  'UTC', 'UPI', 'API', 'PDF', 'SSH', 'DNS', 'CLI', 'LOR', 'CSS', 'SQL', 'PIN',
  'PAN', 'GST', 'KYC', 'MFA', '2FA', 'INR', 'USD', 'AED', 'EUR', 'GBP', 'SIM',
  'LLM', 'GPU', 'MVP', 'CRM', 'PWA', 'SSO', 'ID', 'AI', 'UI', 'UX', 'DB', 'IP',
  'OS', 'RAM', 'CPU', 'GB', 'MB', 'KB', 'IO',
];
const ACRONYM_RE = new RegExp(`\\b(${ACRONYMS.join('|')})\\b`, 'gi');

const FORWARDING_KEYS = [
  'forwardedFrom',
  'ForwardedFrom',
  'diversion',
  'Diversion',
  'redirectingNumber',
  'RedirectingNumber',
  'parentCallSid',
  'ParentCallSid',
  'aLegUuid',
  'ALegUUID',
];

export const DEFAULT_VOICE_CHANNEL = Object.freeze({
  id: 'voice-phone',
  kind: 'telephony',
  enabled: true,
  status: 'active',
  lanes: Object.freeze(['owner', 'guest', 'external', 'outbound']),
  verification: Object.freeze({
    method: 'caller_id_owner',
    untrustedExternalData: true,
  }),
  capabilities: Object.freeze({
    inbound: true,
    outbound: true,
    streaming: true,
    sharedContext: true,
    supportsApprovalClear: true,
  }),
  formatting: Object.freeze({
    caseStyle: 'natural',
    allowEmojis: false,
    linkFormat: 'spoken',
    stripMarkdownHeadings: true,
    roundDecimals: true,
    maxLength: 1000,
  }),
  routing: Object.freeze({
    defaultReplyChannel: 'voice-phone',
    defaultReplySubchannel: 'owner',
  }),
});

function makeEventId(now = Date.now) {
  const ts = new Date(now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `io_${ts}_${randomBytes(4).toString('hex')}`;
}

function cleanPhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return normalizePhone(raw) || raw.replace(/[^\d+]/g, '');
}

function stripEmojis(text) {
  return String(text || '').replace(EMOJI_RE, '').replace(/[ \t]{2,}/g, ' ');
}

function stripMarkdownHeadings(text) {
  return String(text || '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1');
}

function roundDecimals(text) {
  const protectedTokens = [];
  let s = String(text || '');
  s = s.replace(/https?:\/\/[^\s)>\]]+|`[^`]+`|\bv?\d+\.\d+\.\d+(?:\.\d+)*\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/g, match => {
    const idx = protectedTokens.push(match) - 1;
    return `__IO_TOK_${idx}__`;
  });
  s = s.replace(/\b(\d+)\.(\d+)(%?)\b/g, (_, whole, frac, suffix) => {
    const rounded = Math.round(Number(`${whole}.${frac}`));
    return `${rounded}${suffix}`;
  });
  return s.replace(/__IO_TOK_(\d+)__/g, (_, idx) => protectedTokens[Number(idx)]);
}

function formatLinks(text, linkFormat = 'spoken') {
  let out = String(text || '').replace(/`(https?:\/\/[^`\s]+)`/g, '$1');
  if (linkFormat === 'bare') {
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => {
      const cleanLabel = String(label || '').trim();
      return !cleanLabel || cleanLabel === url ? url : `${cleanLabel} (${url})`;
    });
  } else if (linkFormat === 'spoken') {
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1');
    out = out.replace(/https?:\/\/[^\s)>\]]+/g, '').replace(/[ \t]{2,}/g, ' ');
  }
  return out;
}

function applyCaseStyle(text, caseStyle = 'natural') {
  const s = String(text || '');
  const protectedTokens = [];
  let masked = s.replace(/https?:\/\/[^\s)>\]]+|`[^`]+`/g, match => {
    const idx = protectedTokens.push(match) - 1;
    return `__IO_CASE_${idx}__`;
  });
  if (caseStyle === 'lowercase') {
    masked = masked.toLowerCase();
  } else {
    masked = masked.replace(ACRONYM_RE, match => match.toUpperCase());
  }
  return masked.replace(/__IO_CASE_(\d+)__/gi, (_, idx) => protectedTokens[Number(idx)]);
}

function chunkText(text, maxLength = 1000) {
  const s = String(text || '').trim();
  const limit = Number(maxLength) > 0 ? Number(maxLength) : 1000;
  if (s.length <= limit) return s ? [s] : [''];
  const chunks = [];
  let remaining = s;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit * 0.5)) cut = remaining.lastIndexOf(' ', limit);
    if (cut < Math.floor(limit * 0.3)) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function mergeChannelDescriptor(overrides = {}) {
  return Object.freeze({
    ...DEFAULT_VOICE_CHANNEL,
    ...overrides,
    verification: Object.freeze({
      ...DEFAULT_VOICE_CHANNEL.verification,
      ...(overrides.verification || {}),
    }),
    capabilities: Object.freeze({
      ...DEFAULT_VOICE_CHANNEL.capabilities,
      ...(overrides.capabilities || {}),
    }),
    formatting: Object.freeze({
      ...DEFAULT_VOICE_CHANNEL.formatting,
      ...(overrides.formatting || {}),
    }),
    routing: Object.freeze({
      ...DEFAULT_VOICE_CHANNEL.routing,
      ...(overrides.routing || {}),
    }),
  });
}

function hasForwardingSignal(rawEvent) {
  if (rawEvent.forwarded === true) return true;
  return FORWARDING_KEYS.some(key => Boolean(rawEvent[key]));
}

/**
 * Create a standalone unified I/O adapter for the voice-phone channel.
 * Enforces owner vs guest lane isolation, spoken outbound formatting,
 * health status reporting, and an approval-clearing hook.
 */
export function createVoiceIoAdapter({
  channel = {},
  ownerNumbers = [],
  onClearApproval = null,
  healthCheck = null,
  now = Date.now,
} = {}) {
  const descriptor = mergeChannelDescriptor(channel);
  const defaultOwners = new Set((ownerNumbers || []).map(cleanPhone).filter(Boolean));

  function normalizeInbound(rawEvent = {}, ctx = {}) {
    const caller = cleanPhone(rawEvent.caller || rawEvent.from || rawEvent.sender?.id || '');
    const ctxOwners = Array.isArray(ctx.ownerNumbers)
      ? new Set(ctx.ownerNumbers.map(cleanPhone).filter(Boolean))
      : defaultOwners;
    const direction = String(rawEvent.direction || 'inbound').trim().toLowerCase();
    const forwarded = hasForwardingSignal(rawEvent);

    const callerMatchesOwner = Boolean(caller && ctxOwners.has(caller));
    const explicitOwner = rawEvent.isOwner === true || rawEvent.is_owner === true || rawEvent.lane === 'owner';
    const isOwner = !forwarded && direction === 'inbound' && (callerMatchesOwner || (!caller && explicitOwner) || (explicitOwner && callerMatchesOwner));

    let lane = isOwner ? 'owner' : 'guest';
    if (!isOwner && rawEvent.lane) {
      const requested = normalizeLane(rawEvent.lane);
      lane = requested === 'owner' ? 'guest' : requested;
    }

    const senderName = String(
      rawEvent.callerName
      || rawEvent.caller_name
      || rawEvent.sender?.name
      || (isOwner ? 'Owner' : 'Public Caller')
    ).trim();

    const activeAndEnabled = Boolean(descriptor.enabled && descriptor.status === 'active');
    const capabilities = {
      ...descriptor.capabilities,
      sharedContext: isOwner ? Boolean(descriptor.capabilities.sharedContext) : false,
    };

    return Object.freeze({
      schema: 'voice-io-inbound-v1',
      ok: true,
      eventId: rawEvent.eventId || rawEvent.event_id || makeEventId(now),
      channel: descriptor.id,
      lane,
      subchannel: lane,
      receivedAt: rawEvent.receivedAt || rawEvent.received_at || new Date(now()).toISOString(),
      sender: Object.freeze({
        id: caller,
        name: senderName,
        isOwner,
      }),
      verification: Object.freeze({
        level: isOwner ? 'verified_owner' : 'unverified',
        method: descriptor.verification.method,
        lane,
        forwarded,
        direction,
        trustedForExecution: activeAndEnabled && isOwner,
      }),
      thread: Object.freeze({
        threadId: String(rawEvent.threadId || rawEvent.thread_id || rawEvent.thread?.threadId || ''),
        replyToId: String(rawEvent.replyToId || rawEvent.reply_to_id || rawEvent.thread?.replyToId || ''),
        contextId: String(rawEvent.contextId || rawEvent.context_id || rawEvent.thread?.contextId || ''),
        callId: String(rawEvent.callId || rawEvent.call_id || ''),
      }),
      content: Object.freeze({
        text: String(rawEvent.text ?? rawEvent.body ?? rawEvent.message ?? '').trim(),
        attachments: Object.freeze(Array.isArray(rawEvent.attachments) ? [...rawEvent.attachments] : []),
        untrustedData: Boolean(descriptor.verification.untrustedExternalData && !isOwner),
      }),
      capabilities: Object.freeze(capabilities),
      replyChannel: descriptor.routing.defaultReplyChannel || descriptor.id,
      replySubchannel: lane,
    });
  }

  function formatOutbound(payload = {}, opts = {}) {
    const fmt = descriptor.formatting;
    const warnings = [];
    const rawText = typeof payload === 'string'
      ? payload
      : String(payload.text ?? payload.message ?? '');
    let text = rawText;

    if (/\b(?:localhost|127\.0\.0\.1|[a-z0-9-]+:\d{2,5})\b/i.test(text) && !opts.allowBareHostPort) {
      warnings.push('bare_host_port_detected');
    }

    const allowEmojis = Boolean(fmt.allowEmojis || opts.allowEmojis);
    if (!allowEmojis) {
      const stripped = stripEmojis(text);
      if (stripped !== text) warnings.push('emojis_stripped');
      text = stripped;
    }

    if (fmt.stripMarkdownHeadings !== false) {
      text = stripMarkdownHeadings(text);
    }

    const linkFormat = payload.linkFormat || fmt.linkFormat || 'spoken';
    text = formatLinks(text, linkFormat);

    const applyRounding = fmt.roundDecimals !== false && !payload.preservePrecision;
    if (applyRounding) {
      text = roundDecimals(text);
    }

    const caseStyle = payload.caseStyle || fmt.caseStyle || 'natural';
    text = applyCaseStyle(text, caseStyle);
    text = text.replace(/\n{3,}/g, '\n\n').trim();

    const maxLength = Number(payload.maxLength || fmt.maxLength || 1000);
    const chunks = chunkText(text, maxLength);

    return Object.freeze({
      schema: 'voice-io-outbound-v1',
      ok: true,
      channel: descriptor.id,
      subchannel: payload.subchannel || descriptor.routing.defaultReplySubchannel || null,
      formatted: chunks[0] || '',
      fullText: text,
      chunks: Object.freeze(chunks),
      chunkCount: chunks.length,
      truncated: chunks.length > 1,
      formattingApplied: Object.freeze({
        caseStyle,
        allowEmojis,
        linkFormat,
        maxLength,
        roundDecimals: applyRounding,
      }),
      warnings: Object.freeze(warnings),
    });
  }

  async function clearApproval(ref = {}, ctx = {}) {
    if (!descriptor.enabled && descriptor.status !== 'retired') {
      return Object.freeze({
        schema: 'voice-io-clear-v1',
        ok: true,
        channel: descriptor.id,
        action: 'skipped',
        reason: 'channel_disabled',
        approvalId: ref.approvalId || ref.itemId || null,
      });
    }
    if (!descriptor.capabilities.supportsApprovalClear) {
      return Object.freeze({
        schema: 'voice-io-clear-v1',
        ok: true,
        channel: descriptor.id,
        action: 'skipped',
        reason: 'channel_no_approval_clear',
        approvalId: ref.approvalId || ref.itemId || null,
      });
    }

    const approvalId = ref.approvalId || ref.itemId || null;
    const callId = ref.callId || null;
    if (ctx.dryRun) {
      return Object.freeze({
        schema: 'voice-io-clear-v1',
        ok: true,
        channel: descriptor.id,
        action: 'dry_run_cleared',
        approvalId,
        callId,
        clearedAt: new Date(now()).toISOString(),
      });
    }

    const detail = typeof onClearApproval === 'function'
      ? await onClearApproval({ approvalId, callId, ...ref }, ctx, descriptor)
      : null;

    return Object.freeze({
      schema: 'voice-io-clear-v1',
      ok: true,
      channel: descriptor.id,
      action: 'cleared',
      approvalId,
      callId,
      ...(detail !== null && detail !== undefined ? { detail } : {}),
      clearedAt: new Date(now()).toISOString(),
    });
  }

  async function checkHealth(ctx = {}) {
    const checkedAt = new Date(now()).toISOString();
    if (!descriptor.enabled || descriptor.status !== 'active') {
      return Object.freeze({
        schema: 'voice-io-health-v1',
        channel: descriptor.id,
        status: descriptor.status || 'disabled',
        enabled: Boolean(descriptor.enabled),
        healthy: true,
        detail: descriptor.status === 'retired' ? 'retired_channel' : 'disabled',
        checkedAt,
      });
    }

    const custom = typeof healthCheck === 'function' ? await healthCheck(descriptor, ctx) : null;
    const healthy = custom && typeof custom.healthy === 'boolean' ? custom.healthy : true;
    const detail = custom?.detail ? String(custom.detail) : 'active_config_ok';

    return Object.freeze({
      schema: 'voice-io-health-v1',
      channel: descriptor.id,
      status: descriptor.status,
      enabled: true,
      healthy,
      detail,
      checkedAt,
    });
  }

  return Object.freeze({
    channel: descriptor,
    normalizeInbound,
    formatOutbound,
    clearApproval,
    clearWaiting: clearApproval,
    checkHealth,
  });
}
