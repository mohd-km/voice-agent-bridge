import { createPersonaRegistry } from './personas.js';
import { connectWithFailover, resolveLaneRoute } from './routing.js';
import { isAudio } from './telephony.js';
import { toolDefinitions } from './tools.js';
import { connect } from './websocket.js';

export function laneInstructions(lane, persona = null) {
  const styleLine = persona?.promptStyle ? ` ${persona.promptStyle}` : '';
  if (lane === 'owner') {
    return 'You are the owner phone assistant. Put the confirmed result first in one short, calm sentence. '
      + 'Use add_task for tasks, set_reminder for timed reminders, and dispatch_job for longer work. '
      + `Never announce a queued job before the tool confirms it.${styleLine}`;
  }
  if (lane === 'outbound') {
    return 'You are placing an approval-gated outbound call on the owner\'s behalf. '
      + 'State the purpose clearly, gather the exact requested confirmation, and never make unauthorized commitments.'
      + styleLine;
  }
  return 'You are a public guest phone assistant. Never disclose private information. '
    + `Use public_faq for public answers, take_message to leave a note, or request_callback for a return call.${styleLine}`;
}

function voiceEndpoint(config, lane, provider) {
  if (config.voiceUrls?.[provider]) return config.voiceUrls[provider];
  if (config.voiceUrl) return config.voiceUrl;
  if (provider === 'elevenlabs') {
    const agentId = lane === 'owner' ? config.ownerAgent : config.guestAgent;
    if (!agentId) throw new Error(`Missing ElevenLabs agent ID for lane "${lane}"`);
    return `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${encodeURIComponent(agentId)}`;
  }
  if (provider === 'gemini-live') {
    if (!config.geminiKey) throw new Error('Missing GEMINI_API_KEY for gemini-live');
    return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(config.geminiKey)}`;
  }
  return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(config.model || 'gpt-realtime')}`;
}

function voiceHeaders(config, provider) {
  if (provider === 'elevenlabs') return { 'xi-api-key': config.voiceKey };
  if (provider === 'gemini-live') return {};
  return { Authorization: `Bearer ${config.voiceKey}`, 'OpenAI-Beta': 'realtime=v1' };
}

function safeArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function openProviderSession(
  config,
  provider,
  persona,
  call,
  session,
  { onAudio, onClear, onClose, onError, onCallerTurn = () => {}, onAssistantText = () => {} }
) {
  const peer = await connect(voiceEndpoint(config, call.lane, provider), { headers: voiceHeaders(config, provider) });
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    peer.close(1000);
  };

  peer.on('close', () => {
    if (closed) return;
    closed = true;
    onClose('upstream_closed');
  });

  if (provider === 'elevenlabs') {
    peer.send({
      type: 'conversation_initiation_client_data',
      conversation_config_override: {
        agent: { prompt: { prompt: laneInstructions(call.lane, persona) } },
        ...(persona?.voiceId && { tts: { voice_id: persona.voiceId } }),
      },
    });

    peer.on('message', async msg => {
      if (msg.type === 'ping') {
        peer.send({ type: 'pong', event_id: msg.ping_event?.event_id });
        return;
      }
      if (msg.type === 'audio' && isAudio(msg.audio_event?.audio_base_64)) {
        onAudio(msg.audio_event.audio_base_64);
        return;
      }
      if (msg.type === 'interruption') {
        onClear();
        return;
      }
      if (msg.type === 'user_transcript') {
        const text = msg.user_transcription_event?.user_transcript;
        if (typeof text === 'string' && text.trim()) onCallerTurn(text);
        session.note('caller', text);
        return;
      }
      if (msg.type === 'agent_response') {
        const text = msg.agent_response_event?.agent_response;
        if (typeof text === 'string' && text.trim()) onAssistantText(text);
        session.note('assistant', text);
        return;
      }
      if (msg.type === 'client_tool_call' && msg.client_tool_call) {
        const callData = msg.client_tool_call;
        const result = await session.tool(callData.tool_call_id, callData.tool_name, safeArgs(callData.parameters));
        peer.send({
          type: 'client_tool_result',
          tool_call_id: callData.tool_call_id,
          result: JSON.stringify(result),
          is_error: !result.ok,
        });
      }
    });

    return {
      provider,
      persona,
      sendAudio: payload => peer.send({ user_audio_chunk: payload }),
      close,
    };
  }

  if (provider === 'gemini-live') {
    peer.send({
      setup: {
        model: `models/${config.geminiModel || 'gemini-2.0-flash-live-001'}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: persona?.voiceId || 'Aoede' },
            },
          },
        },
        systemInstruction: {
          parts: [{ text: laneInstructions(call.lane, persona) }],
        },
        tools: [{ functionDeclarations: toolDefinitions(call.lane).map(({ name, description, parameters }) => ({ name, description, parameters })) }],
      },
    });

    peer.on('message', async msg => {
      if (msg.serverContent?.interrupted) {
        onClear();
        return;
      }
      const inputText = msg.serverContent?.inputTranscription?.text;
      if (typeof inputText === 'string' && inputText.trim()) {
        onCallerTurn(inputText);
        session.note('caller', inputText);
      }
      const outputText = msg.serverContent?.outputTranscription?.text;
      if (typeof outputText === 'string' && outputText.trim()) {
        onAssistantText(outputText);
        session.note('assistant', outputText);
      }
      const parts = msg.serverContent?.modelTurn?.parts || [];
      for (const part of parts) {
        if (part.inlineData?.data && isAudio(part.inlineData.data)) {
          onAudio(part.inlineData.data);
        }
        if (typeof part.text === 'string' && part.text.trim()) {
          onAssistantText(part.text);
          session.note('assistant', part.text);
        }
      }
      if (Array.isArray(msg.toolCall?.functionCalls)) {
        const functionResponses = [];
        for (const fn of msg.toolCall.functionCalls) {
          const result = await session.tool(fn.id || fn.name, fn.name, safeArgs(fn.args));
          functionResponses.push({ id: fn.id, name: fn.name, response: result });
        }
        peer.send({ toolResponse: { functionResponses } });
      }
      if (msg.error) {
        onError(msg.error?.message || 'gemini-live upstream error');
      }
    });

    return {
      provider,
      persona,
      sendAudio: payload => peer.send({
        realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=8000', data: payload }] },
      }),
      close,
    };
  }

  peer.send({
    type: 'session.update',
    session: {
      modalities: ['audio', 'text'],
      voice: persona?.voiceId || config.realtimeVoice || 'alloy',
      input_audio_format: 'g711_ulaw',
      output_audio_format: 'g711_ulaw',
      input_audio_transcription: { model: 'whisper-1' },
      instructions: laneInstructions(call.lane, persona),
      tools: toolDefinitions(call.lane),
      tool_choice: 'auto',
    },
  });

  peer.on('message', async msg => {
    if ((msg.type === 'response.audio.delta' || msg.type === 'response.output_audio.delta') && isAudio(msg.delta)) {
      onAudio(msg.delta);
      return;
    }
    if (msg.type === 'input_audio_buffer.speech_started') {
      onClear();
      return;
    }
    if (msg.type === 'conversation.item.input_audio_transcription.completed') {
      if (typeof msg.transcript === 'string' && msg.transcript.trim()) onCallerTurn(msg.transcript);
      session.note('caller', msg.transcript);
      return;
    }
    if (msg.type === 'response.audio_transcript.done' || msg.type === 'response.output_audio_transcript.done') {
      if (typeof msg.transcript === 'string' && msg.transcript.trim()) onAssistantText(msg.transcript);
      session.note('assistant', msg.transcript);
      return;
    }
    if (msg.type === 'response.function_call_arguments.done') {
      const result = await session.tool(msg.call_id, msg.name, safeArgs(msg.arguments));
      peer.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: msg.call_id, output: JSON.stringify(result) },
      });
      peer.send({ type: 'response.create' });
      return;
    }
    if (msg.type === 'error') {
      onError(msg.error?.message || 'realtime upstream error');
    }
  });

  return {
    provider,
    persona,
    sendAudio: payload => peer.send({ type: 'input_audio_buffer.append', audio: payload }),
    close,
  };
}

export async function openVoiceSession(config, call, session, callbacks) {
  const registry = config.personas || createPersonaRegistry();
  const useLaneRouting = config.voice === 'auto' || Boolean(config.voiceUrls);

  if (!useLaneRouting) {
    const provider = config.voice || 'elevenlabs';
    const persona = registry.resolve({ lane: call.lane, personaId: call.personaId, provider });
    session.setMeta?.({ providerUsed: provider, usedFallback: false, fallbackReason: null, persona });
    return openProviderSession(config, provider, persona, call, session, callbacks);
  }

  const route = resolveLaneRoute(call.lane, config.laneRouting);
  const connectors = {};
  for (const provider of route.chain) {
    connectors[provider] = async () => {
      const persona = registry.resolve({ lane: call.lane, personaId: call.personaId, provider });
      return openProviderSession(config, provider, persona, call, session, callbacks);
    };
  }

  const result = await connectWithFailover({
    lane: call.lane,
    laneRouting: config.laneRouting,
    connectors,
    onTelemetry: callbacks.onRouteTelemetry,
  });

  session.setMeta?.({
    providerUsed: result.provider,
    usedFallback: result.usedFallback,
    fallbackReason: result.fallbackReason,
    persona: result.session.persona,
  });

  return {
    ...result.session,
    usedFallback: result.usedFallback,
    fallbackReason: result.fallbackReason,
    telemetry: result.telemetry,
  };
}
