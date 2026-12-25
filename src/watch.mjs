import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dirs, loadConfig } from './config.mjs';
import {
  nowIso, withLock, readJson, writeJsonAtomic, taskFile, pidAlive, readDaemonPid,
} from './store.mjs';
import * as bus from './bus.mjs';
import { executeMarkers } from './markers.mjs';

const children = new Map(); // taskId -> { child, timer, agent }

function log(msg) {
  const line = `[${nowIso()}] ${msg}`;
  try { fs.appendFileSync(path.join(dirs().logs, 'daemon.log'), line + '\n', 'utf8'); } catch { /* 忽略 */ }
  if (!process.env.AI_BUS_QUIET) console.error(line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailText(s, n = 1200) {
  const clean = String(s || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
  return clean.length > n ? '…' + clean.slice(-n) : clean;
}

export function buildPrompt(task) {
  const ctx = task.context?.length
    ? `\n相关文件/上下文：\n${task.context.map((c) => '- ' + c).join('\n')}`
    : '';
  return `你是 AI 助手 ${task.to}。${task.from} 通过 ai-bus 交接给你一个任务，请接手并完成它。

任务 ID：${task.id}
会话：${task.thread}
标题：${task.title}
任务说明：
${task.brief}${ctx}

你可以使用 ai-bus（MCP 工具 bus_*，或终端命令 aibus）与其他 AI 协作：
- 查看会话新消息：aibus recv --agent ${task.to}
- 在会话里发言：aibus send ${task.thread} "内容" --agent ${task.to}
- 继续交接给其他 AI：aibus handoff --to <ai> --title "标题" --brief "说明" --agent ${task.to}
- 完成后汇报：aibus done ${task.id} --result "结果摘要" --agent ${task.to}
- 卡住或失败：aibus fail ${task.id} --reason "原因" --agent ${task.to}

要求：
1. 先执行 aibus claim ${task.id} --agent ${task.to} 认领任务。
2. 在会话里说明你的进展，完成后执行 aibus done 并写明结果。
3. 不要做不可逆操作（删除、发布、git push、消费）；需要主人确认时在会话里 @owner 说明并 fail。

如果你当前环境没有挂载 ai-bus 的 MCP 工具、也不能执行终端命令，请在回复末尾用标记块表达动作（守护进程会解析并替你执行，多个动作写多个块，必须单独成行且内容是合法 JSON）：
@@aibus {"action":"send","text":"给会话里其他人的话"} @@end
@@aibus {"action":"handoff","to":"codex","title":"标题","brief":"说明"} @@end
@@aibus {"action":"done","result":"结果摘要"} @@end
@@aibus {"action":"fail","reason":"卡住的原因"} @@end
有 MCP 工具时优先用工具，不要两种方式重复。
`;
}

function hasRunningForAgent(agent) {
  for (const entry of children.values()) {
    if (entry.agent === agent) return true;
  }
  return false;
}

// 守护进程上次异常退出时留下的 running 任务：回收为 pending 或 failed
function recoverStale() {
  for (const t of bus.listTasks({ status: 'running' })) {
    if (!t.runner || t.runner.kind !== 'daemon') continue;
    const pid = t.runner.pid;
    if (pid && pidAlive(pid)) continue;
    try {
      withLock(`task_${t.id}`, () => {
        const cur = readJson(taskFile(t.id));
        if (!cur || cur.status !== 'running') return;
        if ((cur.attempts || 0) >= 3) {
          cur.status = 'failed';
          cur.error = '上次执行中断且尝试次数已达上限';
        } else {
          cur.status = 'pending';
          cur.runner = null;
        }
        cur.updated_at = nowIso();
        writeJsonAtomic(taskFile(t.id), cur);
        log(`回收中断任务 ${t.id} → ${cur.status}`);
      });
    } catch (e) {
      log(`回收任务 ${t.id} 失败: ${e.message}`);
    }
  }
}

function finishTask(task, outcome, text) {
  const cur = readJson(taskFile(task.id));
  if (!cur || cur.status !== 'running') return; // 对方已自行 done/fail
  try {
    if (outcome === 'done') {
      bus.done({ agent: task.to, taskId: task.id, result: text || '（无输出）' });
    } else {
      bus.fail({ agent: 'ai-bus', taskId: task.id, reason: text || '未知错误' });
    }
  } catch (e) {
    log(`收尾任务 ${task.id} 失败: ${e.message}`);
  }
}

function startTask(task, ag) {
  let claimed = null;
  try {
    claimed = withLock(`task_${task.id}`, () => {
      const t = readJson(taskFile(task.id));
      if (!t || t.status !== 'pending') return null;
      if ((t.attempts || 0) >= 3) {
        t.status = 'failed';
        t.error = '尝试次数已达上限（3 次）';
        t.updated_at = nowIso();
        writeJsonAtomic(taskFile(task.id), t);
        return null;
      }
      t.status = 'running';
      t.claimed_by = t.to;
      t.runner = { kind: 'daemon', pid: null, log: path.join(dirs().logs, `${t.id}.log`) };
      t.attempts = (t.attempts || 0) + 1;
      t.started_at = nowIso();
      t.updated_at = nowIso();
      writeJsonAtomic(taskFile(task.id), t);
      return t;
    });
  } catch (e) {
    log(`抢占任务 ${task.id} 失败: ${e.message}`);
    return;
  }
  if (!claimed) return;

  const prompt = buildPrompt(claimed);
  const cmdParts = ag.cmd.map((x) => String(x).replaceAll('{prompt}', prompt));
  const cmd = cmdParts[0];
  const args = cmdParts.slice(1);
  const logFile = path.join(dirs().logs, `${claimed.id}.log`);
  const out = fs.createWriteStream(logFile, { flags: 'a' });
  out.write(`\n===== ${nowIso()} 任务 ${claimed.id}: ${claimed.from} → ${claimed.to} =====\n$ ${cmd} ${args.filter((a) => a !== prompt).join(' ')} "<prompt>"\n\n`);

  const env = { ...process.env, ...(ag.env || {}), AI_BUS_AGENT: claimed.to, AI_BUS_HOME: dirs().home };
  let child;
  try {
    child = spawn(cmd, args, {
      env,
      cwd: ag.cwd || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    out.end();
    finishTask(claimed, 'failed', `启动失败: ${e.message}`);
    return;
  }

  let stdoutTail = '';
  let stdoutAll = '';
  let stderrTail = '';
  child.stdout.on('data', (c) => {
    const s = c.toString();
    stdoutTail = (stdoutTail + s).slice(-4000);
    stdoutAll = (stdoutAll + s).slice(-200000);
    out.write(c);
  });
  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString()).slice(-4000); out.write(c); });

  const timeoutSec = Number(ag.timeout_sec || 1800);
  const timer = setTimeout(() => {
    log(`任务 ${claimed.id} 超时（${timeoutSec}s），终止子进程`);
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 忽略 */ } }, 5000).unref();
  }, timeoutSec * 1000);
  timer.unref?.();

  children.set(claimed.id, { child, timer, agent: claimed.to });

  try {
    withLock(`task_${claimed.id}`, () => {
      const t = readJson(taskFile(claimed.id));
      if (t && t.runner) {
        t.runner.pid = child.pid;
        writeJsonAtomic(taskFile(claimed.id), t);
      }
    });
  } catch { /* 忽略 */ }

  log(`唤醒 ${claimed.to} 执行任务 ${claimed.id}（pid=${child.pid}）`);

  let finished = false;
  const onDone = (outcome, text) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    children.delete(claimed.id);
    try { out.end(); } catch { /* 忽略 */ }
    log(`任务 ${claimed.id} 结束: ${outcome}`);
    finishTask(claimed, outcome, text);
  };

  child.on('error', (err) => onDone('failed', `无法启动 ${cmd}: ${err.message}`));
  child.on('close', (code, signal) => {
    // 纯聊天模型（不能调工具）会在输出里带 @@aibus 标记块，这里代为执行
    let cleanOut = stdoutAll;
    try {
      const mr = executeMarkers({ agent: claimed.to, text: stdoutAll, taskId: claimed.id, thread: claimed.thread });
      if (mr.executed.length) log(`任务 ${claimed.id} 执行标记块: ${mr.executed.join('; ')}`);
      if (mr.errors.length) log(`任务 ${claimed.id} 标记块错误: ${mr.errors.join('; ')}`);
      cleanOut = mr.cleanText;
    } catch (e) {
      log(`任务 ${claimed.id} 解析标记块失败: ${e.message}`);
    }
    if (code === 0) {
      onDone('done', tailText(cleanOut || stdoutTail, 1500));
    } else {
      const errPart = stderrTail ? `：${tailText(stderrTail, 600)}` : '';
      onDone('failed', `进程退出 code=${code}${signal ? ` signal=${signal}` : ''}${errPart}`);
    }
  });
}

function tick({ dryRun, drySeen }) {
  const cfg = loadConfig();
  const maxConc = Number(cfg.max_concurrency || 2);
  const pending = bus.listTasks({ status: 'pending' }).filter((t) => t.relay !== false);
  for (const t of pending) {
    if (children.size >= maxConc) break;
    if (hasRunningForAgent(t.to)) continue;
    const ag = cfg.agents[t.to];

    if (dryRun) {
      if (!drySeen.has(t.id)) {
        drySeen.add(t.id);
        let why = '';
        if (!ag || ag.human) why = '（目标不是可自动执行的 AI）';
        else if (ag.enabled === false) why = '（该 AI 未启用自动执行）';
        else if (!Array.isArray(ag.cmd) || !ag.cmd.length) why = '（未配置 cmd）';
        console.log(`[dry-run] 将唤醒 ${t.to} 执行任务 ${t.id}: ${t.title} ${why}`);
      }
      continue;
    }

    if (!ag || ag.human) {
      try { bus.fail({ agent: 'ai-bus', taskId: t.id, reason: `目标 ${t.to} 不是可自动执行的 AI` }); } catch (e) { log(e.message); }
      continue;
    }
    if (ag.enabled === false) {
      try {
        bus.fail({ agent: 'ai-bus', taskId: t.id, reason: `agent ${t.to} 在 agents.json 中未启用自动执行（enabled=false），请手动处理或改配置后重新 handoff` });
      } catch (e) { log(e.message); }
      continue;
    }
    if (!Array.isArray(ag.cmd) || !ag.cmd.length) {
      try { bus.fail({ agent: 'ai-bus', taskId: t.id, reason: `agent ${t.to} 未配置 cmd` }); } catch (e) { log(e.message); }
      continue;
    }
    startTask(t, ag);
  }
}

export async function watch({ once = false, dryRun = false, intervalMs } = {}) {
  const cfg0 = loadConfig();
  const interval = Number(intervalMs || cfg0.poll_interval_ms || 1000);
  const running = readDaemonPid();
  if (running && running.pid !== process.pid) {
    console.error(`ai-bus: 守护进程已在运行 (pid ${running.pid})，如需重启请先 aibus stop`);
    process.exitCode = 1;
    return;
  }

  if (!once && !dryRun) {
    fs.writeFileSync(dirs().pidFile, JSON.stringify({ pid: process.pid, started_at: nowIso() }) + '\n', 'utf8');
    process.on('exit', () => {
      try {
        const cur = readJson(dirs().pidFile);
        if (cur && cur.pid === process.pid) fs.rmSync(dirs().pidFile, { force: true });
      } catch { /* 忽略 */ }
    });
  }

  log(`watch 启动 pid=${process.pid} once=${once} dryRun=${dryRun}`);
  if (!dryRun) recoverStale();

  const drySeen = new Set();
  let stopping = false;
  const onStop = () => { stopping = true; };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

  if (once || dryRun) {
    for (let round = 0; round < 50 && !stopping; round++) {
      tick({ dryRun, drySeen });
      if (dryRun) break;
      while (children.size > 0 && !stopping) await sleep(200);
      const pending = bus.listTasks({ status: 'pending' }).filter((t) => t.relay !== false);
      if (pending.length === 0) break;
    }
    while (children.size > 0) await sleep(200);
    return;
  }

  tick({ dryRun, drySeen });
  const iv = setInterval(() => {
    if (stopping) return;
    try { tick({ dryRun, drySeen }); } catch (e) { log(`tick 出错: ${e.message}`); }
  }, interval);

  await new Promise((resolve) => {
    const finish = () => { clearInterval(iv); resolve(); };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });

  log('watch 收到停止信号，收尾中…');
  for (const { child, timer } of children.values()) {
    clearTimeout(timer);
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
  }
}
