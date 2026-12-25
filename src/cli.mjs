import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION, busHome, dirs, ensureInit, loadConfig } from './config.mjs';
import { readDaemonPid } from './store.mjs';
import * as bus from './bus.mjs';
import * as fmt from './format.mjs';
import { startMcpServer } from './mcp.mjs';
import { watch } from './watch.mjs';
import { executeMarkers } from './markers.mjs';
import { collectDoctor, doctorText } from './doctor.mjs';
import { startWeb } from './web.mjs';

const BIN = fileURLToPath(new URL('../bin/aibus.mjs', import.meta.url));
const BOOL_FLAGS = new Set([
  'once', 'dry-run', 'no-relay', 'daemon', 'json', 'help', 'version', 'h', 'v', 'quiet', 'mine',
  'clipboard', 'post', 'open',
]);

const HELP = `ai-bus —— 多 AI 协作总线（共享聊天室 + 任务交接 + 自动接力）

用法: aibus <命令> [参数]

命令:
  init                                初始化数据目录（~/.ai-bus）与 agents.json
  send [会话] <内容> [--to AI]         在共享会话里发消息（默认会话 general）
  recv [--thread 会话] [--limit N]     读取自己未读的新消息
  rooms                               列出所有会话
  handoff --to AI --title T --brief B [--context f1,f2] [--thread 会话] [--no-relay]
                                      把任务交接给另一个 AI
  tasks [状态] [--mine]                查看任务（pending/running/done/failed/blocked）
  claim <任务ID>                       认领指派给自己的任务
  done <任务ID> --result "结果"         标记任务完成
  fail <任务ID> --reason "原因"         标记任务失败/卡住
  status                              查看身份、AI 列表、守护进程、未读、我的任务
  watch [--once] [--dry-run]          前台运行自动接力守护进程
  watch --daemon                      后台启动守护进程
  stop                                停止守护进程
  ui [--port 8787] [--host 127.0.0.1] [--open]
                                      启动本地控制台页面：看会话、任务，以主人身份发消息/交接
  doctor [--json]                     Mac 体检：检测三个应用、内置 CLI、MCP 配置并给出接入与唤醒命令
  ingest [内容] [--file 路径 | --clipboard] [--post] [--thread 会话]
                                      解析文本里的 @@aibus 标记块并代为执行（纯聊天应用兜底）
  mcp                                 以 MCP stdio 服务器方式运行（供各 CLI / 应用挂载）

通用参数:
  --agent <名字>    指定自己的身份（默认取环境变量 AI_BUS_AGENT）
  --thread <会话>   指定会话
  --help / --version
`;

function readClipboard() {
  if (process.platform === 'darwin') {
    const r = spawnSync('pbpaste', [], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 ? r.stdout : '';
  }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8', timeout: 8000 });
    return r.status === 0 ? r.stdout : '';
  }
  throw new Error('当前平台不支持 --clipboard，请用 --file 或直接传文本');
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    let key;
    let val;
    if (eq > -1) {
      key = a.slice(2, eq);
      val = a.slice(eq + 1);
    } else {
      key = a.slice(2);
      if (BOOL_FLAGS.has(key)) {
        val = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          val = next;
          i++;
        } else {
          val = true;
        }
      }
    }
    if (flags[key] === undefined) flags[key] = val;
    else flags[key] = [].concat(flags[key], val);
  }
  return { pos, flags };
}

export async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos[0]
    || (flags.help || flags.h ? 'help' : (flags.version || flags.v ? 'version' : 'help'));

  if (cmd === 'help') {
    console.log(HELP);
    return;
  }
  if (cmd === 'version') {
    console.log(`ai-bus ${VERSION}`);
    return;
  }
  if (cmd === 'mcp') {
    startMcpServer();
    return;
  }

  ensureInit();
  const agent = bus.resolveAgent(flags.agent || flags.from);

  switch (cmd) {
    case 'init': {
      const cfg = loadConfig();
      console.log('ai-bus 已初始化');
      console.log(`数据目录: ${busHome()}`);
      console.log(`配置文件: ${dirs().agentsFile}`);
      console.log(`已配置的 AI: ${Object.keys(cfg.agents).join(', ')}`);
      console.log('下一步: 编辑 agents.json 填入各 CLI 的真实命令，然后运行 `aibus watch --daemon`');
      break;
    }
    case 'send': {
      let thread;
      let text;
      if (pos.length >= 3) {
        thread = pos[1];
        text = pos.slice(2).join(' ');
      } else {
        text = pos.slice(1).join(' ');
      }
      const m = bus.send({ agent, thread, text, to: flags.to });
      console.log(`已发送 [${m.thread}] ${m.id}`);
      break;
    }
    case 'recv': {
      const thread = flags.thread || pos[1];
      const msgs = bus.recv({ agent, thread, limit: Number(flags.limit || 50) });
      console.log(msgs.length ? msgs.map(fmt.fmtMessage).join('\n') : '没有新消息');
      break;
    }
    case 'rooms': {
      const list = bus.rooms({ agent });
      console.log(list.length ? list.map(fmt.fmtRoom).join('\n') : '还没有任何会话');
      break;
    }
    case 'handoff': {
      const ctxRaw = flags.context;
      const context = ctxRaw
        ? [].concat(ctxRaw).flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean)
        : [];
      const t = bus.handoff({
        agent,
        to: flags.to,
        title: flags.title,
        brief: flags.brief,
        context,
        thread: flags.thread || pos[1],
        relay: !flags['no-relay'],
      });
      console.log(fmt.fmtTask(t));
      if (t.status === 'pending' && t.relay && !readDaemonPid()) {
        console.log('提示: 守护进程未运行，目标 AI 不会被自动唤醒。运行 `aibus watch --daemon` 启动，或让对方手动 claim。');
      }
      break;
    }
    case 'tasks': {
      const status = flags.status || pos[1];
      let list = bus.listTasks({ status });
      if (flags.mine) list = list.filter((t) => t.to === agent);
      console.log(list.length ? list.map(fmt.fmtTask).join('\n\n') : '没有任务');
      break;
    }
    case 'claim': {
      const t = bus.claim({ agent, taskId: flags.task || pos[1] });
      console.log(fmt.fmtTask(t));
      break;
    }
    case 'done': {
      const result = flags.result || pos.slice(2).join(' ');
      const t = bus.done({ agent, taskId: pos[1], result });
      console.log(fmt.fmtTask(t));
      break;
    }
    case 'fail': {
      const reason = flags.reason || pos.slice(2).join(' ');
      const t = bus.fail({ agent, taskId: pos[1], reason });
      console.log(fmt.fmtTask(t));
      break;
    }
    case 'status': {
      console.log(fmt.fmtStatus(bus.status({ agent })));
      break;
    }
    case 'ui': {
      const port = Number(flags.port || 8787);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`非法的端口: ${flags.port}`);
      startWeb({ port, host: flags.host ? String(flags.host) : '127.0.0.1', open: !!flags.open });
      break;
    }
    case 'doctor': {
      if (flags.json) console.log(JSON.stringify(collectDoctor({ aibusBin: BIN }), null, 2));
      else console.log(doctorText({ aibusBin: BIN }));
      break;
    }
    case 'ingest': {
      let text = '';
      if (flags.clipboard) {
        text = readClipboard();
      } else if (flags.file) {
        text = fs.readFileSync(String(flags.file), 'utf8');
      } else if (pos.length > 1) {
        text = pos.slice(1).join(' ');
      } else if (!process.stdin.isTTY) {
        text = fs.readFileSync(0, 'utf8');
      }
      if (!text.trim()) throw new Error('没有读到内容（请传文本、--file、--clipboard，或用管道输入）');
      const res = executeMarkers({ agent, text, thread: flags.thread });
      if (res.executed.length) console.log(res.executed.map((s) => `已执行: ${s}`).join('\n'));
      else console.log('未发现 @@aibus 标记块');
      if (res.errors.length) console.log(res.errors.map((s) => `失败: ${s}`).join('\n'));
      if (flags.post) {
        const m = bus.send({ agent, thread: flags.thread, text: res.cleanText || '（无正文）' });
        console.log(`正文已发到 [${m.thread}] ${m.id}`);
      }
      break;
    }
    case 'watch': {
      if (flags.daemon) {
        const running = readDaemonPid();
        if (running) {
          console.log(`守护进程已在运行 (pid ${running.pid})`);
          break;
        }
        const child = spawn(process.execPath, [BIN, 'watch'], {
          detached: true,
          stdio: 'ignore',
          env: process.env,
          cwd: process.cwd(),
        });
        child.unref();
        console.log(`守护进程已启动 (pid ${child.pid})，日志: ${path.join(dirs().logs, 'daemon.log')}`);
        break;
      }
      await watch({
        once: !!flags.once,
        dryRun: !!flags['dry-run'],
        intervalMs: flags.interval ? Number(flags.interval) : undefined,
      });
      break;
    }
    case 'stop': {
      const running = readDaemonPid();
      if (!running) {
        console.log('守护进程未运行');
        try { fs.rmSync(dirs().pidFile, { force: true }); } catch { /* 忽略 */ }
        break;
      }
      try {
        process.kill(running.pid, 'SIGTERM');
      } catch (e) {
        console.log(`发送停止信号失败: ${e.message}`);
      }
      try { fs.rmSync(dirs().pidFile, { force: true }); } catch { /* 忽略 */ }
      console.log(`已停止守护进程 (pid ${running.pid})`);
      break;
    }
    default:
      console.error(`未知命令: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}
