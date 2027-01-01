# Call Agent (Voice Agent Bridge)

A three-lane telephony assistant handling owner inbound tasks, screened external/guest calls, and approval-gated outbound calls, with configurable per-lane provider routing (Gemini Live and ElevenLabs failover), a 3-persona stock voice registry (no voice clone required), dual-output spoken briefs plus structured JSON/Markdown logs, and unified per-contact call + WhatsApp memory.

The standalone edition grew out of the telephony bridge in the [Digital Brain project](https://brain.mohammed-km.in). It connects Twilio or Plivo to Gemini Live, ElevenLabs Conversational AI, or OpenAI Realtime with strict code-enforced lane isolation and automatic sensitive-field redaction. For direct browser WebRTC voice (no PSTN latency), see the companion [Live Voice Assistant](https://github.com/mohd-km/live-voice-assistant) ([talk.mohammed-km.in](https://talk.mohammed-km.in)).

[Try the demo](https://call.mohammed-km.in) · [Mohammed KM Projects](https://www.mohammed-km.in/projects)

## Quickstart

Node 22+ is required. Run the local demo immediately with no API keys or phone number:

```bash
git clone https://github.com/mohd-km/voice-agent-bridge.git && cd voice-agent-bridge
npm run demo -- --once
```

## Per-Lane Provider Routing & Failover

Set `VOICE_PROVIDER=auto` (or override `LANE_ROUTING`) to route each call lane to its best primary provider with automatic failover and structured route telemetry (`src/routing.js`):

| Lane | Primary Provider | Fallback Provider | Default Stock Persona |
|---|---|---|---|
| `owner` | Gemini Live (`gemini-live`) | ElevenLabs (`elevenlabs`) | `executive-assistant` |
| `guest` / `external` | ElevenLabs (`elevenlabs`) | Gemini Live (`gemini-live`) | `calm-receptionist` |
| `outbound` | ElevenLabs (`elevenlabs`) | Gemini Live (`gemini-live`) | `direct-coordinator` |

Configure custom routes with `LANE_ROUTING` using either compact syntax or JSON:

```bash
VOICE_PROVIDER=auto
LANE_ROUTING=owner=gemini-live>elevenlabs,guest=elevenlabs>gemini-live,external=elevenlabs>gemini-live,outbound=elevenlabs>gemini-live
```

If the primary provider fails to connect or errors during session setup, `connectWithFailover()` automatically fails over to the lane's fallback provider and records `providerUsed`, `usedFallback`, `fallbackReason`, and attempt latency in telemetry and the call log.

## Outbound Call Guard, Provider Waterfall & Unified I/O Adapter

Three standalone, zero-dependency modules reinforce outbound safety, provider resilience, and channel normalization:

- **Outbound call guard (`src/outbound-guard.js`)**: `createOutboundGuard()` and `createOutboundGuardFromEnv()` validate E.164 targets, enforce fail-closed global holds, check blocklists (taking precedence over allowlists) and TRAI-140 spam prefixes, block calls during configured quiet hours (`OUTBOUND_QUIET_HOURS`, e.g. `22:00-08:00@UTC`), apply sliding-window rate limits and per-number cooldowns, and gate live dialing on explicit approval or non-mutating `dryRun` checks.
- **Provider waterfall (`src/provider-waterfall.js`)**: `createProviderWaterfall()` and `runStartupWaterfall()` provide deterministic, lane-aware startup failover across configured voice providers (`gemini-live`, `elevenlabs`, `realtime`), tracking consecutive failures and cooldown windows (`cooldownMs`, `failureThreshold`) and probing the earliest-expiring provider when all routes are cooling.
- **Unified I/O adapter (`src/io-adapter.js`)**: `createVoiceIoAdapter()` implements the standalone `voice-phone` channel contract (`DEFAULT_VOICE_CHANNEL`) with `normalizeInbound()` (isolating verified owner calls from forwarded or external guest calls), `formatOutbound()` (speech-ready text normalization, link stripping, rounding, and chunking), `clearApproval()`, and `checkHealth()`.

## 3-Persona Stock Registry (No Voice Clone Required)

The bridge ships with 3 stock personas in `src/personas.js` that work immediately with standard provider voices, no voice cloning required:

1. **`executive-assistant`** (default for `owner`): concise, calm, result-first tone (`Aoede` on Gemini Live, stock Rachel on ElevenLabs, `alloy` on Realtime).
2. **`calm-receptionist`** (default for `guest` / `external`): warm, measured, polite, boundary-clear tone (`Kore` on Gemini Live, stock Sarah on ElevenLabs, `shimmer` on Realtime).
3. **`direct-coordinator`** (default for `outbound`): focused, crisp, goal-driven tone (`Charon` on Gemini Live, stock Adam on ElevenLabs, `echo` on Realtime).

Override lane defaults with `OWNER_PERSONA`, `GUEST_PERSONA`, `EXTERNAL_PERSONA`, or `OUTBOUND_PERSONA`, or supply an optional `CUSTOM_VOICE_ID` if you prefer your own voice ID.

### Custom personas (`VOICE_PERSONAS_FILE`)

Set `VOICE_PERSONAS_FILE` to an optional JSON file with `overrides` for stock personas or a `custom` map for named roles:

```json
{
  "custom": {
    "scheduler": {
      "base": "calm-receptionist",
      "label": "Scheduler",
      "promptStyle": "Collect the caller's preferred contact times."
    }
  }
}
```

Assign the custom role with `GUEST_PERSONA=scheduler` or `EXTERNAL_PERSONA=scheduler`. Lane permissions continue to govern access to tools and private data.

## Dual-Output: Spoken Brief + Structured Written Log

Every call and assistant turn produces two synchronized outputs (`src/dual-output.js`):

- **Spoken brief**: a concise, speech-ready plain-English summary (free of Markdown symbols) suitable for instant voice readback or push notification.
- **Structured written log**: both a machine-readable JSON record and a formatted Markdown log containing `callId`, `lane`, `providerUsed`, `usedFallback`, `fallbackReason`, `persona`, `decisions`, `actionItems`, `transcript`, and timestamps, persisted atomically to `DATA_DIR/<lane>-summaries/`.

## Configuration

All settings are environment variables. Copy `.env.example` to `.env` and fill in what you use. Nothing is required for demo mode.

| Variable | Purpose |
|---|---|
| `TELEPHONY_PROVIDER`, `TELEPHONY_AUTH_TOKEN` | Twilio or Plivo, and the token used to verify signed webhooks |
| `PUBLIC_BASE_URL` | Your public HTTPS origin, used for signature validation |
| `OWNER_PHONE_NUMBERS` | Comma-separated E.164 numbers treated as the owner lane |
| `VOICE_PROVIDER`, `LANE_ROUTING` | Voice backend and per-lane primary and fallback order |
| `VOICE_API_KEY`, `VOICE_AGENT_ID`, `VOICE_GUEST_AGENT_ID` | Primary ElevenLabs account |
| `VOICE_API_KEY_SECONDARY`, `VOICE_AGENT_ID_SECONDARY` | Optional second ElevenLabs account, tried after the primary |
| `GEMINI_API_KEY`, `GEMINI_LIVE_MODEL` | Gemini Live, the last step of the account waterfall |
| `EXTERNAL_DESK_TOOL_TOKENS` | Comma-separated bearer tokens allowed to call tools from an external desk |
| `OWNER_PERSONA`, `GUEST_PERSONA`, `EXTERNAL_PERSONA`, `OUTBOUND_PERSONA`, `CUSTOM_VOICE_ID` | Stock personas and voice override |
| `DATA_DIR`, `PUBLIC_FAQ_FILE`, `CONTACTS_FILE` | Where call records, public answers and contacts live |

## Phone Operator Primitives

Both `src/phone-operator.js` and `src/account-waterfall.js` are wired directly into `src/server.js` with full backward compatibility when secondary credentials or operator callbacks are unset:

- **Run controls (`src/phone-operator.js`)**: `createRunControls({ steer, inspect, diff })` provides `steer_run`, `xray_run` and `diff_summary`, exposed on `POST /desk/tools`. Each returns one short, speech-ready line with links and markup stripped.
- **Quick lookup and pre-LLM shortcuts**: `createQuickLookup()` answers 10 local topics (hours, location, pricing, booking, contact, callback, languages, privacy, identity, help) with no model call, and `createShortcuts()` matches goodbye, repeat, hold and lookups on caller turns before the model replies.
- **Clean hang-up**: `buildHangupTwiml()` ends with a trailing `<Hangup/>` (used on `POST /webhook` with `OperatorAction=hangup`, `POST /desk/tools` with `tool: "hangup"`, and goodbye shortcuts), and `createHangupController()` waits for a 2800 ms audio floor before teardown so the goodbye is never clipped.
- **Task whispers**: `createTaskWhispers()` runs per active call on a 5-second interval, deduplicates updates, pauses while the brain is busy and defers while audio is still playing. Queue updates through `POST /desk/tools` with `tool: "whisper"`.
- **Account waterfall (`src/account-waterfall.js`)**: when `VOICE_API_KEY_SECONDARY` and `VOICE_AGENT_ID_SECONDARY` are configured, `buildAccountPlan()` and `runAccountWaterfall()` try the primary ElevenLabs account, then the secondary ElevenLabs account, then Gemini Live. `GET /health` reports active `accountSlots` and `deskAuthConfigured`.
- **External desk bearer auth**: `createDeskToolAuth()` guards `POST /desk/tools` with constant-time bearer token verification against `EXTERNAL_DESK_TOOL_TOKENS` (comma-separated for zero-downtime rotation). Unconfigured desks fail closed with HTTP `503`.

## Architecture

```
Caller ---> Twilio / Plivo
                |
                | 1. POST /webhook (signed)
                v
        +---------------+
        |  HTTP Server  |---> Check caller ID & direction
        +---------------+       |
                |               +--> Match OWNER_PHONE_NUMBERS -> Owner Lane
                |               +--> Everything else           -> Guest Lane
                |
                | 2. WSS /stream/<callId> (signed)
                v
        +---------------+     Bidirectional audio + tool calls     +------------------+
        |  WS Bridge    |<---------------------------------------->| Voice AI         |
        +---------------+                                          | (ElevenLabs /    |
                |                                                  |  Realtime)       |
                | 3. Lane-checked tools                            +------------------+
                v
        +---------------+
        |  Local Store  |  data/{tasks,reminders,queue,guest-inbox,*-summaries}
        +---------------+
```

## 30s Demo Mode

You do not need any API keys or a phone number to see how it works. Node 22+ is the only requirement.

```bash
npm run demo -- --once
```

Or run `npm run demo` for an interactive menu. The demo boots the real HTTP/WebSocket bridge and a local mock voice server, then runs two calls:

1. **Owner call (`+15550100100`)**: verifies the webhook signature, opens the owner lane, runs `add_task` and `dispatch_job`, records turn latency, and writes an owner summary.
2. **Guest call (`+15550100200`)**: verifies the webhook signature, matches the caller against a local demo contact directory, opens the guest lane, answers a `public_faq` question, blocks an attempted `add_task` call with `forbidden`, saves a message with `take_message`, and writes a guest summary.

Run the unit and integration tests anytime:

```bash
npm test
```

Inspect recent call-turn and barge-in latency metrics from `DATA_DIR/timings.jsonl`:

```bash
npm run timings
```

## Setup Guide

Run `npm run setup` to configure the bridge. It detects coding CLIs on your PATH and asks for the phone and voice settings. Most setups take under a minute if your provider details are ready. Run `npm run setup -- --check` to inspect CLI availability without changing files. You can also point your own coding agent at the commands in this README.

The bridge runs on your PC without a cloud server. Live calls still need a telephony provider, a voice API and a public HTTPS endpoint. Coding CLIs are useful for setup, but are not a real-time voice backend for this bridge. Demo mode needs none of those accounts.


To configure manually instead, copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

1. Set your telephony provider (`TELEPHONY_PROVIDER=twilio` or `plivo`) and its auth token (`TELEPHONY_AUTH_TOKEN`).
2. Set `PUBLIC_BASE_URL` to your public HTTPS origin (for example `https://bridge.example.com`). Signature validation uses this exact origin.
3. Set `OWNER_PHONE_NUMBERS` to a comma-separated list of your E.164 phone numbers (for example `+15550100100`).
4. Pick your voice backend:
   - **Auto per-lane routing (recommended)**: set `VOICE_PROVIDER=auto`, `LANE_ROUTING`, `GEMINI_API_KEY`, `VOICE_API_KEY`, `VOICE_AGENT_ID`, and `VOICE_GUEST_AGENT_ID`.
   - **Gemini Live only**: set `VOICE_PROVIDER=gemini-live` and `GEMINI_API_KEY`.
   - **ElevenLabs only**: set `VOICE_PROVIDER=elevenlabs`, `VOICE_API_KEY`, `VOICE_AGENT_ID` (owner agent), and `VOICE_GUEST_AGENT_ID` (separate guest agent).
   - **Realtime**: set `VOICE_PROVIDER=realtime`, `LLM_PROVIDER=openai`, `LLM_API_KEY` (or `VOICE_API_KEY`), `REALTIME_MODEL`, and `REALTIME_VOICE`.
5. Point your Twilio or Plivo phone number webhook (`POST`) to `https://your-domain/webhook`.

Start the server:

```bash
npm start
```

Check health:

```bash
curl http://127.0.0.1:8080/health
```

## Security and Guest-Lane Isolation

Prompt instructions alone are not a security boundary. The bridge enforces lane separation in code before any tool runs:

- **Signed webhooks and streams**: every `POST /webhook` and `WSS /stream/<callId>` upgrade is checked with Twilio HMAC-SHA1 or Plivo v3 HMAC-SHA256 using timing-safe comparison. Unsigned or tampered requests get `403`.
- **Strict owner matching**: a call only enters the `owner` lane when `From` matches `OWNER_PHONE_NUMBERS`, `Direction` is `inbound`, and no forwarding headers (`ForwardedFrom`, `Diversion`, `RedirectingNumber`, `ParentCallSid`, `ALegUUID`) are present.
- **Separate tool tables**: `guest` callers only see `public_faq`, `take_message`, and `request_callback`. Even if a model tries to call `add_task`, `set_reminder`, or `dispatch_job`, the bridge returns `forbidden`.
- **Separate ElevenLabs agents**: when using ElevenLabs, the config loader refuses to start if `VOICE_AGENT_ID` and `VOICE_GUEST_AGENT_ID` are the same.
- **Unified per-contact call + WhatsApp memory & spam guard**: `createCallerMemory()` merges chronological call summaries and 1:1 WhatsApp messages per normalized phone number while `sanitizeText()` strips OTPs, UPI IDs, and long digit strings before prompt injection, and `isSpamOrTrai140()` blocks Indian TRAI-140 telemarketers and custom spam lists before answer.
- **Safe local contact matching**: an optional `CONTACTS_FILE` JSON directory resolves normalized E.164 numbers to sanitized caller metadata for post-call summaries and guest inbox records. If two different contacts share one number, the lookup returns `null` rather than guessing, and guest tools never return private contact fields to the caller.
- **Turn-latency and barge-in telemetry**: the bridge marks the first spoken audio chunk per caller turn (`mark` on Twilio, `checkpoint` on Plivo) and logs `first_answer_played` and `audio_cleared` timings to `DATA_DIR/timings.jsonl` with `0600` permissions. Run `npm run timings` (or `npm run timings -- --hours 24`) to inspect median and p95 latency per lane.
- **Atomic local storage**: tasks, reminders, async jobs, guest messages, and post-call summaries are written atomically to `DATA_DIR` with `0700`/`0600` permissions.

## Optional: running on a cloud server

For 24/7 phone access, install Node 22 and this project on a small VPS, run `npm run setup`, and start the bridge. Use Tailscale for private administration and a public HTTPS reverse proxy for carrier webhooks and audio. A carrier cannot call a private-only Tailscale address. The same setup can run on a PC while it is online.

## Self-Hosting

The bridge binds to `127.0.0.1:8080` by default. Put it behind a TLS reverse proxy such as Caddy or Nginx so Twilio and Plivo can reach `POST /webhook` and upgrade `WSS /stream/<callId>` over HTTPS on port 443.

Make sure your reverse proxy passes the original `Host` and request path unchanged so webhook signature checks match `PUBLIC_BASE_URL`. Keep `DATA_DIR` on local disk and back it up if you rely on saved tasks or call summaries.

## Interactive prototype & visual flow

Try the live browser prototype (zero setup, runs in your browser): [call.mohammed-km.in](https://call.mohammed-km.in)

## Preview

![Desktop preview](docs/screenshot-desktop.png)

```mermaid
flowchart LR
  A[Incoming Phone Call] --> B[Signed Webhook Verification]
  B --> C{Caller ID Check}
  C -->|Owner Number| D[Owner Lane: Tasks & Async Handoff]
  C -->|External Caller| E[Sandboxed Guest Lane: FAQ & Message Only]
  D --> F[Post-Call Summary]
  E --> F
```

## Interconnections

`voice-agent-bridge` works standalone out of the box, and connects cleanly with three sibling Digital Brain apps when you want a full voice + CRM + task workflow:

- **[Live Voice Assistant (`live-voice-assistant`)](https://github.com/mohd-km/live-voice-assistant)** ([talk.mohammed-km.in](https://talk.mohammed-km.in)), Browser WebRTC voice companion for zero-PSTN-latency conversations. Connect them by pointing both apps at the same `DATA_DIR` or shared Digital Brain folder so tasks and spoken briefs stay aligned between phone calls and browser voice sessions.
- **[Personal Network & People Graph (`people-network`)](https://github.com/mohd-km/people-network)** ([people.mohammed-km.in](https://people.mohammed-km.in)), Supplies the trusted contact directory (`CONTACTS_FILE`) and relationship context. Export your contacts JSON from `people-network` to `CONTACTS_FILE` so incoming callers resolve cleanly to name, company, and role, and feed post-call structured logs back into contact timelines.
- **[Personal Agent Memory Hub (`memory-hub`)](https://github.com/mohd-km/memory-hub)** ([hub.mohammed-km.in](https://hub.mohammed-km.in)), Central inbox for tasks, approvals, and async job tracking. Point `LOCAL_HUB_DIR` at your Memory Hub workspace (or read `DATA_DIR/{tasks,reminders,queue,guest-inbox,*-summaries}`) so owner tasks, guest messages, dual-output call logs, and approval-gated outbound callbacks flow directly into your daily hub.

## How it connects to the Digital Brain

In my own setup, this bridge is the phone front door to my [Digital Brain Architecture](https://brain.mohammed-km.in), giving me full owner tools when I call while keeping external callers inside a strict public guest lane. Run it standalone on your PC or VPS with your own Twilio/Plivo and voice AI keys.

## Part of the Digital Brain Architecture

[Digital Brain Architecture](https://brain.mohammed-km.in/) maps both workflows.

In the connected system, [Call Agent](https://call.mohammed-km.in/) handles three-lane PSTN telephony with unified call + WhatsApp contact memory, while one tap on the Three-Bar Pulse button in [Input Engine](https://input.mohammed-km.in/) morphs in-place into the [Live Voice Assistant](https://talk.mohammed-km.in/) liquid-silver WebRTC orb with active app context preloaded.

[Memory Hub](https://hub.mohammed-km.in/), [Research Desk](https://desk.mohammed-km.in/) and [Build Pipeline](https://builder.mohammed-km.in/) share a cross-app Hub and quick-task routing. One Idea Recommendation Engine suggests tasks, projects, research and builds.

Each open-source edition runs independently.

Start with the full system map: **[Digital Brain Architecture (brain.mohammed-km.in)](https://brain.mohammed-km.in)**

Think of the Digital Brain as the **DNA of your information**: a portable Markdown folder of memory, rules, and project state that can be cloned across multiple machines (a dual-computing setup with your local PC and an optional cloud server) and orchestrated by your coding agents (Claude Code, Codex, Gemini, Antigravity).

From a software standpoint, each repository below is intentionally shipped as an **independent, standalone tool** so you can install just one piece on your PC in two minutes with zero cloud required. Their value multiplies when you connect them around a shared Digital Brain folder and optional cloud node:

| Component | What it does in the system | Interactive Prototype | Open-Source Repo |
|---|---|---|---|
| **Digital Brain Architecture** | Core portable Markdown memory, routing, and dual-platform architecture | [brain.mohammed-km.in](https://brain.mohammed-km.in) | System architecture |
| **Multi-Node Agent Engine** | Routes work across local CLIs, API failover, and PC + cloud compute nodes | [engine.mohammed-km.in](https://engine.mohammed-km.in) | [mohd-km/agent-engine](https://github.com/mohd-km/agent-engine) |
| **Personal Agent Memory Hub** | Daily one-page hub for tasks, 5-type inline approvals, and multi-agent job tracking | [hub.mohammed-km.in](https://hub.mohammed-km.in) | [mohd-km/memory-hub](https://github.com/mohd-km/memory-hub) |
| **Deep Research Report Desk** | Report-first research workspace with inline SVG charts to ingest new ideas into your brain | [desk.mohammed-km.in](https://desk.mohammed-km.in) | [mohd-km/research-desk](https://github.com/mohd-km/research-desk) |
| **Software Build Pipeline** | Staged Idea -> Spec -> Approve -> Build -> Verify cockpit for software projects | [builder.mohammed-km.in](https://builder.mohammed-km.in) | [mohd-km/build-pipeline](https://github.com/mohd-km/build-pipeline) |
| **Personal Network and People Graph** | Human-first personal CRM for circles, warm intro paths, meeting prep, and opportunities | [people.mohammed-km.in](https://people.mohammed-km.in) | [mohd-km/people-network](https://github.com/mohd-km/people-network) |
| **Telegram Agent Control Desk** | Mobile chat front door with allowlist auth, inline Approve/Decline buttons, and briefings | [telegram.mohammed-km.in](https://telegram.mohammed-km.in) | [mohd-km/telegram-agent](https://github.com/mohd-km/telegram-agent) |
| **Call Agent (Voice Agent Bridge)** **(this repo)** | Three-lane PSTN phone assistant with owner, guest, and outbound lanes plus unified call + WhatsApp contact memory | [call.mohammed-km.in](https://call.mohammed-km.in) | [mohd-km/voice-agent-bridge](https://github.com/mohd-km/voice-agent-bridge) |
| **Live Voice Assistant** | Direct browser-to-ElevenLabs WebRTC orb with standing token pool prefetch, hardware AEC barge-in, and warm workers | [talk.mohammed-km.in](https://talk.mohammed-km.in) | [mohd-km/live-voice-assistant](https://github.com/mohd-km/live-voice-assistant) |

## Optional local callback worker

On a POSIX host, create a private directory on a local filesystem that
supports hard links and directory fsync. Set `LOCAL_HUB_DIR` to its absolute
path in the bridge and any compatible local app that can request callbacks.
Set `CALLBACK_ADAPTER` to the absolute path of your own executable. The
existing webhook and streaming flows operate independently of this worker.
Use `npm run callback-worker` to process the local queue without starting a
webhook listener or configuring inbound calling credentials.

The worker passes one JSON line on standard input with `key`, `app`,
`surface`, `noRedial: true`, and, where applicable, `subjectId`. The adapter must use its own
configured destination and issue at most one call per invocation, without
automatic retries. Configure its credentials separately. Exit zero once
the request has been submitted. On error or timeout, the worker records
an uncertain outcome and leaves the claim in place.

A callback is scoped to one app surface or one stable record ID for the
life of the ledger. The worker syncs an exclusive claim to disk before
launching the adapter. Concurrent workers, repeat requests, interrupted
dispatches and restarts all consult that claim. Keep the request, claim
and outcome directories under the same root. Restoring an older snapshot
of that root loses its later claims and voids the no-redial guarantee.

`npm test` exercises the worker through injected adapters and local child processes that write synthetic receipts (`test/callback.test.js` requires POSIX directory `fsync`, so its 4 tests are skipped on Windows).
