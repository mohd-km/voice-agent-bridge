import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function syncDirectory(directory) {
  // Windows can use atomic local records for the Hub. Callback claims require
  // directory fsync, so the callback queue is restricted to POSIX hosts.
  if (process.platform === 'win32') return;
  const descriptor = openSync(directory, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function ensureDirectory(directory) {
  const parent = dirname(directory);
  if (!existsSync(parent)) ensureDirectory(parent);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  syncDirectory(parent);
}

// Publish a whole record atomically and fail if another process published first.
export function publish(file, record) {
  const directory = dirname(file);
  const temporary = join(directory, '.' + randomUUID());
  try {
    const descriptor = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(descriptor, JSON.stringify(record));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      linkSync(temporary, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return false;
    }
    syncDirectory(directory);
    return true;
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function read(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function records(directory, pattern) {
  return readdirSync(directory).filter(name => pattern.test(name)).sort();
}

export function localDirectory(directory, child) {
  const target = resolve(directory, child);
  ensureDirectory(target);
  return target;
}
