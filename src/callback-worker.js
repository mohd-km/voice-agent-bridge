import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createCallbackQueue } from './callback.js';

export function commandAdapter(command) {
  if (!isAbsolute(command)) throw new Error('CALLBACK_ADAPTER must be an absolute executable path.');
  return request => new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { PATH: process.env.PATH },
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('Callback adapter outcome is uncertain.'));
    });
    child.stdin.end(JSON.stringify(request) + '\n');
  });
}

export function startCallbackWorker(directory, invoke, report = console.error) {
  if (!isAbsolute(directory)) throw new Error('LOCAL_HUB_DIR must be absolute.');
  const queue = createCallbackQueue(directory);
  let pending = false;
  const poll = async () => {
    if (pending) return;
    pending = true;
    try {
      await queue.drain(invoke);
    } catch {
      report('Callback queue stopped. Check local queue integrity.');
      clearInterval(timer);
    } finally {
      pending = false;
    }
  };
  const timer = setInterval(poll, 500);
  void poll();
  return () => clearInterval(timer);
}

export function startConfiguredCallbacks(env = process.env) {
  if (!env.CALLBACK_ADAPTER) throw new Error('Set CALLBACK_ADAPTER for the callback worker.');
  if (!env.LOCAL_HUB_DIR) throw new Error('Set LOCAL_HUB_DIR for the callback worker.');
  return startCallbackWorker(env.LOCAL_HUB_DIR, commandAdapter(env.CALLBACK_ADAPTER));
}
