import { startConfiguredCallbacks } from './callback-worker.js';

try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const stopCallbacks = startConfiguredCallbacks();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stopCallbacks);
console.log('Local callback worker is ready.');
