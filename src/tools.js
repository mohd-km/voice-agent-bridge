import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildDualOutput, buildTurnDualOutput } from './dual-output.js';

export function createStore(root) {
  return {
    async write(collection, record) {
      const directory = join(root, collection);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      const temporary = join(directory, `.${id}.tmp`);
      try {
        const file = await open(temporary, 'wx', 0o600);
        try {
          await file.writeFile(JSON.stringify({ id, ...record }, null, 2) + '\n');
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, join(directory, `${id}.json`));
        // Persist the directory entry on POSIX hosts so a successful receipt survives an OS crash.
        if (process.platform !== 'win32') {
          const handle = await open(directory, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
        return id;
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}

const tools = Object.freeze({
  public_faq: { lane: 'guest', description: 'Read an approved public answer or list public FAQ topics.',
    fields: { topic: 'FAQ topic key. Leave blank to list topics.' }, required: [] },
  take_message: { lane: 'guest', description: 'Save a message for the owner.',
    fields: { message: 'Message to pass on.' }, required: ['message'] },
  request_callback: { lane: 'guest', description: 'Record a request for the owner to call this caller back.',
    fields: { reason: 'Reason for the callback.' }, required: ['reason'] },
  add_task: { lane: 'owner', description: 'Save a private task.',
    fields: { text: 'Task text.' }, required: ['text'] },
  set_reminder: { lane: 'owner', description: 'Save a private reminder for later processing.',
    fields: { text: 'Reminder text.', due_at: 'Future ISO 8601 date and time with a UTC offset.' },
    required: ['text', 'due_at'] },
  dispatch_job: { lane: 'owner', description: 'Queue long work and keep the call moving.',
    fields: { request: 'Description of the work to do.' }, required: ['request'] },
});

export function toolDefinitions(lane) {
  return Object.entries(tools).filter(([, tool]) => tool.lane === lane).map(([name, tool]) => ({
    type: 'function', name, description: tool.description,
    parameters: { type: 'object', additionalProperties: false, required: tool.required,
      properties: Object.fromEntries(Object.entries(tool.fields)
        .map(([key, description]) => [key, { type: 'string', description }])) },
  }));
}

const failure = (code, message) => ({ ok: false, code, message });

export function createCall(call, store, faq, onError) {
  const startedAt = new Date().toISOString();
  const transcript = [];
  const turnOutputs = [];
  const invocations = new Map();
  const actions = [];
  let sessionMeta = {
    providerUsed: null,
    usedFallback: false,
    fallbackReason: null,
    persona: null,
  };
  let ended;

  async function run(name, args) {
    const tool = Object.hasOwn(tools, name) ? tools[name] : null;
    if (!tool || tool.lane !== call.lane) {
      return failure('forbidden', 'That tool is unavailable on this call.');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.entries(args).some(([key, value]) => !Object.hasOwn(tool.fields, key)
        || typeof value !== 'string' || value.length > 1000)
      || tool.required.some(key => !Object.hasOwn(args, key) || !args[key].trim())) {
      return failure('invalid_arguments', 'The tool received invalid information.');
    }

    if (name === 'public_faq') {
      const topic = args.topic?.trim().toLowerCase();
      return Object.hasOwn(faq, topic) ? { ok: true, answer: faq[topic] }
        : { ok: true, topics: Object.keys(faq) };
    }

    const record = { callId: call.id, createdAt: new Date().toISOString() };
    let collection;
    if (name === 'add_task') {
      collection = 'tasks';
      record.text = args.text.trim();
    } else if (name === 'set_reminder') {
      const due = Date.parse(args.due_at);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(args.due_at)
        || !Number.isFinite(due) || due <= Date.now()) {
        return failure('invalid_due_at', 'Use a future date and time with a time zone.');
      }
      collection = 'reminders';
      record.text = args.text.trim();
      record.dueAt = new Date(due).toISOString();
    } else if (name === 'dispatch_job') {
      collection = 'queue';
      record.request = args.request.trim();
      record.status = 'pending';
    } else {
      collection = 'guest-inbox';
      record.kind = name;
      record.caller = call.caller;
      if (call.contact?.name) record.callerName = call.contact.name;
      if (call.contact?.company) record.callerCompany = call.contact.company;
      if (call.contact?.role) record.callerRole = call.contact.role;
      record.text = (args.message ?? args.reason).trim();
      if (name === 'request_callback' && !call.caller) {
        return failure('caller_unknown', 'There is no callback number on this call. I can take a message.');
      }
    }

    const id = await store.write(collection, record);
    return { ok: true, status: name === 'dispatch_job' ? 'queued' : 'saved', id };
  }

  return {
    tool(id, name, args) {
      if (ended) return Promise.resolve(failure('ended', 'The call has ended.'));
      if (typeof id !== 'string' || !id || id.length > 128 || typeof name !== 'string' || name.length > 64) {
        return Promise.resolve(failure('invalid_tool', 'Invalid tool request.'));
      }
      if (invocations.has(id)) return invocations.get(id);
      if (invocations.size >= 64) return Promise.resolve(failure('limit', 'Tool limit reached.'));
      const pending = run(name, args).catch(() => {
        onError('tool storage failed');
        return failure('storage', 'The request could not be saved.');
      }).then(result => {
        const detail = typeof args?.text === 'string' ? args.text.trim()
          : typeof args?.request === 'string' ? args.request.trim()
          : typeof args?.message === 'string' ? args.message.trim()
          : typeof args?.reason === 'string' ? args.reason.trim()
          : undefined;
        actions.push({
          tool: name,
          outcome: result.status ?? result.code ?? 'answered',
          ...(detail && { detail }),
          ...(result.id && { id: result.id }),
        });
        return result;
      });
      invocations.set(id, pending);
      return pending;
    },
    setMeta(meta = {}) {
      sessionMeta = {
        ...sessionMeta,
        ...(meta.providerUsed !== undefined && { providerUsed: meta.providerUsed }),
        ...(meta.usedFallback !== undefined && { usedFallback: Boolean(meta.usedFallback) }),
        ...(meta.fallbackReason !== undefined && { fallbackReason: meta.fallbackReason }),
        ...(meta.persona !== undefined && { persona: meta.persona }),
      };
    },
    note(role, text) {
      if (ended || transcript.length >= 100 || !['caller', 'assistant'].includes(role)
        || typeof text !== 'string' || !text.trim()) return;
      const cleaned = text.trim().slice(0, 1000);
      transcript.push({ role, text: cleaned });
      if (role === 'assistant') {
        const lastCaller = [...transcript].reverse().find(turn => turn.role === 'caller')?.text || '';
        turnOutputs.push(buildTurnDualOutput({
          callId: call.id,
          lane: call.lane,
          turnIndex: turnOutputs.length + 1,
          callerText: lastCaller,
          assistantText: cleaned,
          providerUsed: sessionMeta.providerUsed || 'elevenlabs',
          usedFallback: sessionMeta.usedFallback,
          persona: sessionMeta.persona,
          action: actions.length > 0 ? actions[actions.length - 1] : null,
        }));
      }
    },
    finish(reason, timings = null) {
      ended ??= (async () => {
        await Promise.all(invocations.values());
        const endedAt = new Date().toISOString();
        const excerpt = transcript.find(turn => turn.role === 'caller')?.text.slice(0, 200);
        const dualOutput = buildDualOutput({
          callId: call.id,
          lane: call.lane,
          providerUsed: sessionMeta.providerUsed || 'elevenlabs',
          usedFallback: sessionMeta.usedFallback,
          fallbackReason: sessionMeta.fallbackReason,
          persona: sessionMeta.persona,
          contact: call.contact || null,
          startedAt,
          endedAt,
          reason,
          actions,
          transcript,
          timings,
        });
        const summary = {
          callId: call.id, lane: call.lane,
          ...(call.contact && { contact: call.contact }),
          providerUsed: dualOutput.writtenLog.json.providerUsed,
          usedFallback: dualOutput.writtenLog.json.usedFallback,
          ...(dualOutput.writtenLog.json.fallbackReason && { fallbackReason: dualOutput.writtenLog.json.fallbackReason }),
          ...(dualOutput.writtenLog.json.persona && { persona: dualOutput.writtenLog.json.persona }),
          startedAt, endedAt, reason,
          summary: excerpt ? `First caller turn: ${excerpt}` : 'No caller transcript was received.',
          spokenBrief: dualOutput.spokenBrief,
          writtenLog: dualOutput.writtenLog,
          ...(turnOutputs.length > 0 && { turnOutputs }),
          actions, transcript,
          ...(timings && { timings }),
        };
        return store.write(`${call.lane}-summaries`, summary);
      })();
      return ended;
    },
  };
}
