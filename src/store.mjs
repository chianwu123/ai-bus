import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dirs } from './config.mjs';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(sleeper, 0, 0, ms);
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

export function safeName(name, what = '名称') {
  const s = String(name ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(s)) {
    throw new Error(`非法的${what}: "${name}"（只允许字母、数字、_ . -，最长 64 位）`);
  }
  return s;
}

export function threadFile(thread) {
  return path.join(dirs().threads, `${thread}.jsonl`);
}

export function metaFile(thread) {
  return path.join(dirs().threads, `${thread}.meta.json`);
}

export function taskFile(id) {
  return path.join(dirs().tasks, `${id}.json`);
}

export function stateFile(agent) {
  return path.join(dirs().state, `${agent}.json`);
}

// 基于 mkdir 的原子锁（跨进程），带过期抢占，避免多个 CLI 同时写坏文件
export function withLock(name, fn, timeoutMs = 8000) {
  const lockDir = path.join(dirs().locks, `${name}.lock`);
  const start = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 15000) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch { /* 锁刚被释放，重试即可 */ }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`ai-bus: 等待锁超时 (${name})`);
      }
      sleepSync(10 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function readDaemonPid() {
  const info = readJson(dirs().pidFile);
  if (info && pidAlive(info.pid)) return info;
  return null;
}
