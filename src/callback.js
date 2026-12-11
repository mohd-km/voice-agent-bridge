import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { localDirectory, publish, read, records } from './local-files.js';

export const callbackSurfaces = Object.freeze({
  memory: Object.freeze({ hub: false, ask: false, document: true, project: true }),
  build: Object.freeze({ projects: false, new: false, project: true }),
  research: Object.freeze({ reports: false, new: false, report: true }),
});

export function callbackContext(app, { surface, subjectId } = {}) {
  const surfaces = typeof app === 'string' && Object.hasOwn(callbackSurfaces, app) && callbackSurfaces[app];
  if (!surfaces || typeof surface !== 'string' || !Object.hasOwn(surfaces, surface) ||
      (surfaces[surface] ? typeof subjectId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(subjectId) : subjectId !== undefined)) {
    throw Object.assign(new Error('Choose a valid callback context.'), { status: 400 });
  }
  return surfaces[surface] ? { app, surface, subjectId } : { app, surface };
}

function keyOf(context) {
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}

export function createCallbackQueue(directory) {
  if (process.platform === 'win32') throw new Error('Persistent callbacks require POSIX directory fsync.');
  const requests = localDirectory(directory, 'callback-requests');
  const claims = localDirectory(directory, 'callback-claims');
  const outcomes = localDirectory(directory, 'callback-outcomes');
  const file = (folder, key) => join(folder, key + '.json');

  function status(key) {
    return read(file(outcomes, key))?.status ??
      (read(file(claims, key)) ? 'claimed' : 'queued');
  }

  return {
    request(app, body) {
      const context = callbackContext(app, body);
      const key = keyOf(context);
      const accepted = publish(file(requests, key), context);
      return { key, accepted, status: status(key) };
    },
    async drain(invoke) {
      for (const name of records(requests, /^[a-f0-9]{64}\.json$/)) {
        const key = name.slice(0, -5);
        const request = read(file(requests, key));
        if (!request) continue;
        const context = callbackContext(request.app, request);
        if (keyOf(context) !== key) throw new Error('Invalid callback record.');
        if (!publish(file(claims, key), { claimed: true })) continue;
        // A claim is permanent. A crash or ambiguous adapter result must never redial.
        let result = 'submitted';
        try {
          await invoke(Object.freeze({ key, ...context, noRedial: true }));
        } catch {
          result = 'uncertain';
        }
        publish(file(outcomes, key), { status: result });
      }
    },
  };
}
