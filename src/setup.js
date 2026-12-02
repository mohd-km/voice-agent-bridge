import { access, readFile, writeFile, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const app = "voice-agent-bridge";
const names = ['claude', 'codex', 'gemini', 'agy'];
async function installed(name) {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(delimiter)) for (const ext of extensions) {
    try { await access(join(dir || '.', name + ext), constants.X_OK); return true; } catch {}
  }
  return false;
}
const found = (await Promise.all(names.map(async n => await installed(n) ? n : null))).filter(Boolean);
let old = ''; try { old = await readFile('.env', 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const existing = Object.fromEntries(old.split(/\r?\n/).map(line => line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2]]));
if (process.argv.includes('--check')) {
  console.log('Installed coding CLIs: ' + (found.join(', ') || 'none detected'));
  console.log('.env: ' + (old ? 'present' : 'not configured'));
  process.exit(0);
}
if (!stdin.isTTY) { console.error('Interactive terminal required. Use --check to inspect setup.'); process.exit(1); }
const rl = createInterface({ input: stdin, output: stdout });
async function ask(label, fallback = '') { const value = (await rl.question(`${label}${fallback ? ` [${fallback}]` : ''}: `)).trim(); return value || fallback; }
async function choose(label, options, fallback) { for (;;) { const v = (await ask(`${label} (${options.join('/')})`, fallback)).toLowerCase(); if (options.includes(v)) return v; console.log('Choose one of the listed options.'); } }
async function required(label) { for (;;) { const value = await ask(label); if (value) return value; console.log('This value is required.'); } }
const values = {};
try {
 console.log('Installed coding CLIs: ' + (found.join(', ') || 'none detected'));
 if (app === 'voice-agent-bridge') {
   values.TELEPHONY_PROVIDER = await choose('Phone provider', ['twilio', 'plivo'], 'twilio');
   values.TELEPHONY_AUTH_TOKEN = await required('Phone provider auth token');
   values.PUBLIC_BASE_URL = await required('Public HTTPS origin (required for live calls)');
   values.OWNER_PHONE_NUMBERS = await ask('Your phone numbers in E.164, comma separated');
   values.VOICE_PROVIDER = await choose('Voice provider', ['elevenlabs', 'realtime'], 'realtime');
   if (values.VOICE_PROVIDER === 'elevenlabs') {
     values.VOICE_API_KEY = await required('ElevenLabs API key');
     values.VOICE_AGENT_ID = await required('Owner agent ID');
     values.VOICE_GUEST_AGENT_ID = await required('Guest agent ID');
   } else { values.LLM_PROVIDER = 'openai'; values.LLM_API_KEY = await required('OpenAI API key'); }
 } else {
   values.LLM_PROVIDER = await choose('Provider', ['cli', 'openai', 'anthropic', 'gemini', 'ollama'], found.length ? 'cli' : 'ollama');
   if (values.LLM_PROVIDER === 'cli') values.LLM_CLI = await choose('Coding CLI', names, found[0] || 'codex');
   else if (values.LLM_PROVIDER !== 'ollama') {
     const key = await required(`${values.LLM_PROVIDER} API key`);
     values[app === 'research-desk' ? `${values.LLM_PROVIDER.toUpperCase()}_API_KEY` : 'LLM_API_KEY'] = key;
   }
 }
 for (const [key, value] of Object.entries(values)) if (/[\r\n]/.test(value)) throw new Error('Newlines are not allowed in settings');
 // Keep unrelated settings and comments. Values are single-line for the apps' dotenv readers.
 const replaced = new Set(); const lines = old.split(/\r?\n/).filter((line, i, all) => !(i === all.length - 1 && line === '')).map(line => {
   const m = line.match(/^([A-Z][A-Z0-9_]*)=/); if (!m || !(m[1] in values)) return line;
   if (replaced.has(m[1])) return null; replaced.add(m[1]); return `${m[1]}=${values[m[1]]}`;
 }).filter(line => line !== null);
 for (const [key, value] of Object.entries(values)) if (!replaced.has(key)) lines.push(`${key}=${value}`);
 await writeFile('.env', lines.join('\n') + '\n', { mode: 0o600 }); await chmod('.env', 0o600);
 console.log('Saved .env. Keep it private.');
} finally { rl.close(); }
