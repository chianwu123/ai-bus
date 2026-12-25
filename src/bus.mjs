import fs from 'node:fs';
import { dirs, loadConfig } from './config.mjs';
import {
  nowIso, newId, safeName, withLock, readJson, writeJsonAtomic,
  threadFile, metaFile, taskFile, stateFile, readDaemonPid,
} from './store.mjs';

// 身份解析优先级：显式参数 > 环境变量 AI_BUS_AGENT > unknown
export function resolveAgent(explicit) {
  const a = String(explicit || process.env.AI_BUS_AGENT || 'unknown').trim();
  return safeName(a, 'AI 名称');
}

function readThread(thread) {
  let raw;
  try {
    raw = fs.readFileSync(threadFile(thread), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 忽略损坏行 */ }
  }
  return out;
}

function listThreadIds() {
  try {
    return fs.readdirSync(dirs().threads)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -'.jsonl'.length));
  } catch {
    return [];
  }
}

function appendMessage(thread, msg) {
  return withLock(`thread_${thread}`, () => {
    const rec = {
      id: newId('m'),
      ts: nowIso(),
      thread,
      from: msg.from || 'unknown',
      to: msg.to || null,
      kind: msg.kind || 'msg',
      text: String(msg.text ?? ''),
      task: msg.task || null,
    };
    fs.appendFileSync(threadFile(thread), JSON.stringify(rec) + '\n', 'utf8');
    const meta = readJson(metaFile(thread), {
      id: thread, title: thread, created_at: rec.ts, message_count: 0,
    });
    meta.message_count = (meta.message_count || 0) + 1;
    meta.updated_at = rec.ts;
    meta.last_from = rec.from;
    meta.last_preview = rec.text.replace(/\s+/g, ' ').slice(0, 80);
    writeJsonAtomic(metaFile(thread), meta);
    return rec;
  });
}

export function touchPresence(agent) {
  try {
    withLock(`state_${agent}`, () => {
      const st = readJson(stateFile(agent), { cursors: {} });
      st.agent = agent;
      st.last_seen = nowIso();
      writeJsonAtomic(stateFile(agent), st);
    });
  } catch { /* 在线状态失败不影响主流程 */ }
}

// ---------- 会话 / 聊天室 ----------

export function send({ agent, thread, text, to }) {
  const cfg = loadConfig();
  const th = safeName(thread || cfg.default_thread || 'general', '会话名');
  const body = String(text ?? '').trim();
  if (!body) throw new Error('消息内容不能为空');
  const target = to ? safeName(to, 'AI 名称') : null;
  touchPresence(agent);
  return appendMessage(th, { from: agent, to: target, kind: 'msg', text: body });
}

export function recv({ agent, thread, limit = 50 }) {
  const threads = thread ? [safeName(thread, '会话名')] : listThreadIds();
  const max = Math.max(1, Number(limit) || 50);
  const result = [];
  withLock(`state_${agent}`, () => {
    const st = readJson(stateFile(agent), { cursors: {} });
    st.agent = agent;
    st.cursors = st.cursors || {};
    for (const th of threads) {
      const msgs = readThread(th);
      let cursor = Number.isInteger(st.cursors[th]) ? st.cursors[th] : 0;
      if (cursor > msgs.length) cursor = 0;
      for (let i = cursor; i < msgs.length; i++) {
        if (result.length >= max) break;
        const m = msgs[i];
        cursor = i + 1;
        if (m.from === agent) continue; // 自己发的不算未读
        result.push(m);
      }
      st.cursors[th] = cursor;
    }
    st.last_seen = nowIso();
    writeJsonAtomic(stateFile(agent), st);
  });
  return result;
}

export function rooms({ agent }) {
  touchPresence(agent);
  const st = readJson(stateFile(agent), { cursors: {} });
  const cursors = st.cursors || {};
  return listThreadIds().map((th) => {
    const meta = readJson(metaFile(th), { id: th, title: th });
    const msgs = readThread(th);
    const cursor = cursors[th] || 0;
    const unread = msgs.slice(cursor).filter((m) => m.from !== agent).length;
    return {
      id: th,
      title: meta.title || th,
      message_count: msgs.length,
      unread,
      last: msgs[msgs.length - 1] || null,
    };
  }).sort((a, b) => String(b.last?.ts || '').localeCompare(String(a.last?.ts || '')));
}

// 只读：列出所有会话（不推进任何人的已读游标，供控制台使用）
export function allThreads() {
  return listThreadIds().map((th) => {
    const meta = readJson(metaFile(th), { id: th, title: th });
    const msgs = readThread(th);
    const last = msgs[msgs.length - 1] || null;
    return {
      id: th,
      title: meta.title || th,
      message_count: msgs.length,
      updated_at: last?.ts || meta.updated_at || null,
      last,
    };
  }).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

// 只读：读取某个会话从 after（消息序号）开始的消息
export function threadMessages(thread, { after = 0 } = {}) {
  const th = safeName(thread, '会话名');
  const msgs = readThread(th);
  const from = Math.max(0, Math.min(Number(after) || 0, msgs.length));
  return { thread: th, total: msgs.length, messages: msgs.slice(from) };
}

// ---------- 任务 / 交接 ----------

export function listTasks({ status } = {}) {
  const dir = dirs().tasks;
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const tasks = files.map((f) => readJson(`${dir}/${f}`)).filter(Boolean);
  const filtered = status ? tasks.filter((t) => t.status === status) : tasks;
  return filtered.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

export function getTask(taskId) {
  const id = safeName(taskId, '任务 ID');
  const t = readJson(taskFile(id));
  if (!t) throw new Error(`任务不存在: ${taskId}`);
  return t;
}

export function handoff({ agent, to, title, brief, context = [], thread, relay }) {
  const cfg = loadConfig();
  const th = safeName(thread || cfg.default_thread || 'general', '会话名');
  if (!to) throw new Error('handoff 需要指定接收方 --to');
  safeName(to, 'AI 名称');
  const target = cfg.agents[to];
  if (!target) throw new Error(`未知的 AI: ${to}（已配置: ${Object.keys(cfg.agents).join(', ')}）`);
  if (target.human) throw new Error(`${to} 是人类，不是 AI，请用 send 给主人留言`);
  if (to === agent) throw new Error('不能把任务交接给自己');
  if (!title || !brief) throw new Error('handoff 需要 title 和 brief');
  const ctx = (Array.isArray(context) ? context : [context]).filter(Boolean).map(String);
  touchPresence(agent);

  // 防死循环：主人发起的新任务总是从 1 开始；AI 之间接力时沿"交给我"的任务链累计深度
  const isHuman = Boolean(cfg.agents[agent]?.human);
  const parent = isHuman
    ? null
    : (listTasks().filter((t) => t.thread === th && t.to === agent
      && ['pending', 'running', 'done', 'failed'].includes(t.status)).at(-1) || null);
  const hops = (parent?.hops ?? 0) + 1;
  const maxHops = Number(cfg.max_hops ?? 8);

  const task = {
    id: newId('t'),
    thread: th,
    title: String(title),
    brief: String(brief),
    context: ctx,
    from: agent,
    to,
    status: 'pending',
    relay: relay === false ? false : cfg.relay !== false,
    hops,
    parent: parent?.id ?? null,
    attempts: 0,
    created_at: nowIso(),
    updated_at: nowIso(),
    started_at: null,
    finished_at: null,
    claimed_by: null,
    runner: null,
    result: null,
    error: null,
  };

  if (hops > maxHops) {
    task.status = 'blocked';
    task.error = `接力深度 ${hops} 超过上限 ${maxHops}，已停下等待主人处理`;
    task.updated_at = nowIso();
  }

  withLock(`task_${task.id}`, () => writeJsonAtomic(taskFile(task.id), task));

  const lines = [`${agent} → ${to} 交接任务 ${task.id}: ${task.title}`, task.brief];
  if (ctx.length) lines.push(`相关文件/上下文: ${ctx.join(', ')}`);
  if (task.status === 'blocked') lines.push(`⚠ ${task.error}`);
  appendMessage(th, { from: agent, to, kind: 'handoff', text: lines.join('\n'), task: task.id });
  return task;
}

export function claim({ agent, taskId }) {
  touchPresence(agent);
  return withLock(`task_${safeName(taskId, '任务 ID')}`, () => {
    const t = readJson(taskFile(taskId));
    if (!t) throw new Error(`任务不存在: ${taskId}`);
    if (t.to !== agent) throw new Error(`任务 ${taskId} 是交给 ${t.to} 的，${agent} 不能认领`);
    if (t.status === 'running' && t.claimed_by === agent) return t; // 幂等
    if (t.status !== 'pending') throw new Error(`任务 ${taskId} 当前状态是 ${t.status}，不能认领`);
    t.status = 'running';
    t.claimed_by = agent;
    t.started_at = t.started_at || nowIso();
    t.updated_at = nowIso();
    writeJsonAtomic(taskFile(taskId), t);
    return t;
  });
}

function assertCanFinish(t, agent) {
  if (agent === 'ai-bus' || agent === 'owner') return; // 守护进程/系统收尾，或主人手动了结
  if (t.to !== agent && t.from !== agent) {
    throw new Error(`任务 ${t.id} 属于 ${t.from} → ${t.to}，${agent} 无权操作`);
  }
}

export function done({ agent, taskId, result }) {
  touchPresence(agent);
  const id = safeName(taskId, '任务 ID');
  const t = withLock(`task_${id}`, () => {
    const cur = readJson(taskFile(id));
    if (!cur) throw new Error(`任务不存在: ${taskId}`);
    assertCanFinish(cur, agent);
    if (!['pending', 'running'].includes(cur.status)) {
      throw new Error(`任务 ${id} 当前状态是 ${cur.status}，不能再标记完成`);
    }
    cur.status = 'done';
    cur.result = String(result ?? '');
    cur.finished_at = nowIso();
    cur.updated_at = nowIso();
    writeJsonAtomic(taskFile(id), cur);
    return cur;
  });
  appendMessage(t.thread, {
    from: agent,
    to: t.from,
    kind: 'result',
    task: t.id,
    text: `任务 ${t.id} 完成：${t.title}\n${t.result}`,
  });
  return t;
}

export function fail({ agent, taskId, reason }) {
  touchPresence(agent);
  const id = safeName(taskId, '任务 ID');
  const t = withLock(`task_${id}`, () => {
    const cur = readJson(taskFile(id));
    if (!cur) throw new Error(`任务不存在: ${taskId}`);
    assertCanFinish(cur, agent);
    if (!['pending', 'running'].includes(cur.status)) {
      throw new Error(`任务 ${id} 当前状态是 ${cur.status}，不能再标记失败`);
    }
    cur.status = 'failed';
    cur.error = String(reason ?? '未说明原因');
    cur.finished_at = nowIso();
    cur.updated_at = nowIso();
    writeJsonAtomic(taskFile(id), cur);
    return cur;
  });
  appendMessage(t.thread, {
    from: agent,
    to: t.from,
    kind: 'system',
    task: t.id,
    text: `任务 ${t.id} 失败：${t.title}\n原因：${t.error}`,
  });
  return t;
}

// ---------- 状态 ----------

export function status({ agent }) {
  const cfg = loadConfig();
  touchPresence(agent);
  const threads = rooms({ agent });
  const myTasks = listTasks().filter((t) => t.to === agent && ['pending', 'running'].includes(t.status));
  return {
    agent,
    home: dirs().home,
    daemon: readDaemonPid(),
    config: cfg,
    threads,
    myTasks,
  };
}
