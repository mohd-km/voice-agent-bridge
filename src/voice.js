import { isAudio } from './telephony.js';
import { toolDefinitions } from './tools.js';
import { connect } from './websocket.js';

export function laneInstructions(lane) {
  if (lane === 'owner') {
    return 'You are the owner phone assistant. Put the confirmed result first in one short, calm sentence. '
      + 'Use add_task for tasks, set_reminder for timed reminders, and dispatch_job for longer work. '
      + 'Never announce a queued job before the tool confirms it.';
  }
  return 'You are a public guest phone assistant. Never disclose private information. '
    + 'Use public_faq for public answers, take_message to leave a note, or request_callback for a return call.';
}

function voiceEndpoint(config, lane) {
  if (config.voiceUrl) return config.voiceUrl;
  if (config.voice === 'elevenlabs') {
    const agentId = lane === 'owner' ? config.ownerAgent : config.guestAgent;
    return `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${encodeURIComponent(agentId)}`;
  }
  return `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(config.model)}`;
}

function voiceHeaders(config) {
  if (config.voice === 'elevenlabs') return { 'xi-api-key': config.voiceKey };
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

export async function openVoiceSession(
  config,
  call,
  session,
  { onAudio, onClear, onClose, onError, onCallerTurn = () => {}, onAssistantText = () => {} }
) {
  const peer = await connect(voiceEndpoint(config, call.lane), { headers: voiceHeaders(config) });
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

  if (config.voice === 'elevenlabs') {
    peer.send({
      type: 'conversation_initiation_client_data',
      conversation_config_override: { agent: { prompt: { prompt: laneInstructions(call.lane) } } },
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
      sendAudio: payload => peer.send({ user_audio_chunk: payload }),
      close,
    };
  }

  peer.send({
    type: 'session.update',
    session: {
      modalities: ['audio', 'text'],
      voice: config.realtimeVoice,
      input_audio_format: 'g711_ulaw',
      output_audio_format: 'g711_ulaw',
      input_audio_transcription: { model: 'whisper-1' },
      instructions: laneInstructions(call.lane),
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
    sendAudio: payload => peer.send({ type: 'input_audio_buffer.append', audio: payload }),
    close,
  };
}
