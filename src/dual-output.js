function cleanSpeechText(text, maxLength = 220) {
  return String(text || '')
    .replace(/[*_`#>[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function summarizeAction(action) {
  const tool = action.tool || 'action';
  const outcome = action.outcome || 'recorded';
  const detail = action.detail ? `: ${cleanSpeechText(action.detail, 120)}` : '';
  return `${tool} (${outcome})${detail}`;
}

function extractDecisions(actions = [], transcript = []) {
  const decisions = [];
  for (const action of actions) {
    if (action.outcome === 'saved' || action.outcome === 'queued' || action.outcome === 'answered') {
      decisions.push(summarizeAction(action));
    } else if (action.outcome === 'forbidden') {
      decisions.push(`Blocked ${action.tool} in restricted lane`);
    }
  }
  if (decisions.length === 0) {
    const lastAssistant = [...transcript].reverse().find(turn => turn.role === 'assistant');
    if (lastAssistant?.text) {
      decisions.push(cleanSpeechText(lastAssistant.text, 160));
    }
  }
  return decisions;
}

function extractActionItems(actions = [], lane = 'guest') {
  const items = [];
  for (const action of actions) {
    if (action.outcome === 'forbidden' || action.outcome === 'invalid_arguments') continue;
    if (action.tool === 'add_task') {
      items.push({ kind: 'task', status: action.outcome || 'saved', detail: action.detail || 'Saved task', id: action.id || null });
    } else if (action.tool === 'set_reminder') {
      items.push({ kind: 'reminder', status: action.outcome || 'saved', detail: action.detail || 'Saved reminder', id: action.id || null });
    } else if (action.tool === 'dispatch_job') {
      items.push({ kind: 'background_job', status: action.outcome || 'queued', detail: action.detail || 'Queued job', id: action.id || null });
    } else if (action.tool === 'take_message') {
      items.push({ kind: 'message', status: action.outcome || 'saved', detail: action.detail || 'Message for owner', id: action.id || null });
    } else if (action.tool === 'request_callback') {
      items.push({ kind: 'callback', status: action.outcome || 'saved', detail: action.detail || 'Callback requested', id: action.id || null });
    }
  }
  if (items.length === 0 && lane === 'outbound') {
    items.push({ kind: 'follow_up', status: 'review', detail: 'Review outbound call outcome', id: null });
  }
  return items;
}

export function buildTurnDualOutput({
  callId,
  lane = 'guest',
  turnIndex = 1,
  callerText = '',
  assistantText = '',
  providerUsed = 'elevenlabs',
  usedFallback = false,
  persona = null,
  action = null,
  timestamp = new Date().toISOString(),
}) {
  const spokenBrief = cleanSpeechText(
    assistantText || (action ? `Completed ${action.tool} with status ${action.outcome}.` : 'Turn recorded.'),
    200
  );

  const writtenLog = {
    callId,
    lane,
    turnIndex,
    providerUsed,
    usedFallback: Boolean(usedFallback),
    persona: persona ? { id: persona.id, label: persona.label, voiceId: persona.voiceId } : null,
    callerText: cleanSpeechText(callerText, 500),
    assistantText: cleanSpeechText(assistantText, 500),
    action: action ? { ...action } : null,
    timestamp,
  };

  return { spokenBrief, writtenLog };
}

export function buildDualOutput({
  callId,
  lane = 'guest',
  providerUsed = 'elevenlabs',
  usedFallback = false,
  fallbackReason = null,
  persona = null,
  contact = null,
  startedAt = new Date().toISOString(),
  endedAt = new Date().toISOString(),
  reason = 'completed',
  actions = [],
  transcript = [],
  timings = null,
}) {
  const decisions = extractDecisions(actions, transcript);
  const actionItems = extractActionItems(actions, lane);
  const callerLabel = contact?.name || (lane === 'owner' ? 'Owner' : 'Caller');

  const firstCaller = transcript.find(turn => turn.role === 'caller')?.text;
  let spokenBrief;
  if (actionItems.length > 0) {
    const primaryItem = actionItems[0];
    const countPhrase = actionItems.length === 1
      ? `1 ${primaryItem.kind.replace('_', ' ')}`
      : `${actionItems.length} action items`;
    spokenBrief = cleanSpeechText(
      `${callerLabel} ${lane} call completed via ${providerUsed}. Logged ${countPhrase}: ${primaryItem.detail}.`,
      220
    );
  } else if (firstCaller) {
    spokenBrief = cleanSpeechText(
      `${callerLabel} ${lane} call completed via ${providerUsed}. Topic: ${firstCaller}.`,
      220
    );
  } else {
    spokenBrief = cleanSpeechText(
      `${callerLabel} ${lane} call ended (${reason}) via ${providerUsed}. No action items recorded.`,
      220
    );
  }

  const personaSummary = persona
    ? {
        id: persona.id,
        label: persona.label,
        tone: persona.tone,
        voiceId: persona.voiceId,
        isCustomVoice: Boolean(persona.isCustomVoice),
      }
    : null;

  const json = {
    callId,
    lane,
    providerUsed,
    usedFallback: Boolean(usedFallback),
    fallbackReason: fallbackReason || null,
    persona: personaSummary,
    ...(contact && { contact }),
    startedAt,
    endedAt,
    reason,
    spokenBrief,
    decisions,
    actionItems,
    turns: transcript.length,
    ...(timings && { timings }),
  };

  const mdLines = [
    `# Call Log: ${callId}`,
    '',
    `- **Lane:** ${lane}`,
    `- **Provider:** ${providerUsed}${usedFallback ? ` (fallback from primary: ${fallbackReason || 'failover'})` : ' (primary)'}`,
    `- **Persona:** ${personaSummary ? `${personaSummary.label} (${personaSummary.id})` : 'default'}`,
    ...(contact?.name ? [`- **Contact:** ${contact.name}${contact.company ? ` (${contact.company})` : ''}`] : []),
    `- **Started:** ${startedAt}`,
    `- **Ended:** ${endedAt}`,
    `- **End Reason:** ${reason}`,
    '',
    '## Spoken Brief',
    '',
    spokenBrief,
    '',
    '## Decisions',
    '',
    ...(decisions.length > 0 ? decisions.map(item => `- ${item}`) : ['- None recorded.']),
    '',
    '## Action Items',
    '',
    ...(actionItems.length > 0
      ? actionItems.map(item => `- [${item.kind}] (${item.status}) ${item.detail}`)
      : ['- None recorded.']),
  ];

  if (transcript.length > 0) {
    mdLines.push('', '## Transcript', '');
    for (const turn of transcript) {
      mdLines.push(`- **${turn.role}:** ${turn.text}`);
    }
  }

  const markdown = mdLines.join('\n') + '\n';

  return {
    spokenBrief,
    writtenLog: {
      json,
      markdown,
    },
  };
}
