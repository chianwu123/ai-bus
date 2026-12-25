import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.2.0';

export function busHome() {
  return process.env.AI_BUS_HOME || path.join(os.homedir(), '.ai-bus');
}

export function dirs() {
  const home = busHome();
  return {
    home,
    threads: path.join(home, 'threads'),
    tasks: path.join(home, 'tasks'),
    state: path.join(home, 'state'),
    locks: path.join(home, 'locks'),
    logs: path.join(home, 'logs'),
    agentsFile: path.join(home, 'agents.json'),
    pidFile: path.join(home, 'daemon.pid'),
  };
}

export const DEFAULT_CONFIG = {
  default_thread: 'general',
  max_hops: 8,
  max_concurrency: 2,
  poll_interval_ms: 1000,
  agents: {
    dps: {
      desc: 'DeepSeek Harness（dsh 无头）',
      enabled: false,
      cmd: ['dsh', '--profile', 'headless', '{prompt}'],
      timeout_sec: 1800,
    },
    codex: {
      desc: 'OpenAI Codex CLI',
      enabled: true,
      cmd: ['codex', 'exec', '{prompt}'],
      timeout_sec: 1800,
    },
    gemini: {
      desc: 'Google Gemini CLI',
      enabled: true,
      cmd: ['gemini', '-p', '{prompt}'],
      timeout_sec: 1800,
    },
    owner: {
      desc: '主人（人类）',
      human: true,
    },
  },
};

export function ensureInit() {
  const d = dirs();
  for (const key of ['home', 'threads', 'tasks', 'state', 'locks', 'logs']) {
    fs.mkdirSync(d[key], { recursive: true });
  }
  if (!fs.existsSync(d.agentsFile)) {
    fs.writeFileSync(d.agentsFile, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
  }
  return d;
}

export function loadConfig() {
  ensureInit();
  const raw = JSON.parse(fs.readFileSync(dirs().agentsFile, 'utf8'));
  const cfg = { ...DEFAULT_CONFIG, ...raw };
  cfg.agents = raw.agents && typeof raw.agents === 'object' ? raw.agents : DEFAULT_CONFIG.agents;
  return cfg;
}
