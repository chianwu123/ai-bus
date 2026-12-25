import readline from 'node:readline';
import { VERSION } from './config.mjs';
import { readDaemonPid } from './store.mjs';
import * as bus from './bus.mjs';
import * as fmt from './format.mjs';

const TOOLS = [
  {
    name: 'bus_send',
    description: '在共享会话（聊天室）里发一条消息，可用 to 指定给某个 AI。只是聊天/通知；想让对方真正接手工作请用 bus_handoff。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息内容' },
        thread: { type: 'string', description: '会话名，默认 general' },
        to: { type: 'string', description: '可选，指定给某个 AI（如 codex / gemini / dps / owner）' },
      },
      required: ['text'],
    },
  },
  {
    name: 'bus_recv',
    description: '读取共享会话里自己还没读过的新消息（自动推进已读游标）。',
    inputSchema: {
      type: 'object',
      properties: {
        thread: { type: 'string', description: '只看某个会话；不填则读所有会话' },
        limit: { type: 'number', description: '最多返回多少条，默认 50' },
      },
    },
  },
  {
    name: 'bus_rooms',
    description: '列出所有会话：消息数、自己的未读数、最后一条消息预览。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'bus_handoff',
    description: '把任务交接给另一个 AI：创建任务单并在会话里发交接消息。守护进程会自动唤醒对方执行（对方也可手动 claim）。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '接收任务的 AI 名称（codex / gemini / dps）' },
        title: { type: 'string', description: '任务标题' },
        brief: { type: 'string', description: '任务说明：要做什么、做到什么程度、卡在哪里' },
        context: { type: 'array', items: { type: 'string' }, description: '相关文件路径 / 背景信息列表' },
        thread: { type: 'string', description: '会话名，默认 general' },
        relay: { type: 'boolean', description: '是否允许守护进程自动唤醒对方，默认 true' },
      },
      required: ['to', 'title', 'brief'],
    },
  },
  {
    name: 'bus_tasks',
    description: '查看任务列表，可按状态过滤（pending / running / done / failed / blocked）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '状态过滤' },
      },
    },
  },
  {
    name: 'bus_claim',
    description: '认领一个指派给自己的待处理任务（手动接手时使用）。',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string', description: '任务 ID，如 t_xxx' } },
      required: ['task_id'],
    },
  },
  {
    name: 'bus_done',
    description: '标记任务完成，并把结果摘要写回会话。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 ID' },
        result: { type: 'string', description: '结果摘要' },
      },
      required: ['task_id', 'result'],
    },
  },
  {
    name: 'bus_fail',
    description: '标记任务失败/卡住，并说明原因。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任务 ID' },
        reason: { type: 'string', description: '失败或卡住的原因' },
      },
      required: ['task_id', 'reason'],
    },
  },
  {
    name: 'bus_status',
    description: '查看自己的身份、已配置的 AI、守护进程是否在跑、未读会话和指派给自己的任务。',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args = {}) {
  const agent = bus.resolveAgent();
  switch (name) {
    case 'bus_send': {
      const m = bus.send({ agent, thread: args.thread, text: args.text, to: args.to });
      return `已发送到 [${m.thread}] (${m.id})`;
    }
    case 'bus_recv': {
      const msgs = bus.recv({ agent, thread: args.thread, limit: Number(args.limit || 50) });
      return msgs.length ? msgs.map(fmt.fmtMessage).join('\n') : '没有新消息';
    }
    case 'bus_rooms': {
      const list = bus.rooms({ agent });
      return list.length ? list.map(fmt.fmtRoom).join('\n') : '还没有任何会话';
    }
    case 'bus_handoff': {
      const context = Array.isArray(args.context) ? args.context : (args.context ? [args.context] : []);
      const t = bus.handoff({
        agent,
        to: args.to,
        title: args.title,
        brief: args.brief,
        context,
        thread: args.thread,
        relay: args.relay !== false,
      });
      let out = fmt.fmtTask(t);
      if (t.status === 'pending' && t.relay && !readDaemonPid()) {
        out += '\n⚠ 守护进程未运行，对方不会被自动唤醒；请在终端执行 aibus watch --daemon，或让对方手动 claim。';
      }
      return out;
    }
    case 'bus_tasks': {
      const list = bus.listTasks({ status: args.status });
      return list.length ? list.map(fmt.fmtTask).join('\n\n') : '没有任务';
    }
    case 'bus_claim':
      return fmt.fmtTask(bus.claim({ agent, taskId: args.task_id }));
    case 'bus_done':
      return fmt.fmtTask(bus.done({ agent, taskId: args.task_id, result: args.result }));
    case 'bus_fail':
      return fmt.fmtTask(bus.fail({ agent, taskId: args.task_id, reason: args.reason }));
    case 'bus_status':
      return fmt.fmtStatus(bus.status({ agent }));
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

// MCP stdio 传输：按行分隔的 JSON-RPC 2.0
export function startMcpServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    try {
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'ai-bus', version: VERSION },
            instructions: 'ai-bus：多 AI 协作总线。用 bus_handoff 交接任务，用 bus_send / bus_recv 在共享会话里沟通，完成后用 bus_done。',
          },
        });
        return;
      }
      if (msg.id === undefined) return; // 通知类消息，无需响应
      if (msg.method === 'ping') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      if (msg.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        return;
      }
      if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params || {};
        try {
          const out = await callTool(name, args || {});
          send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: out }] } });
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `错误：${err?.message || err}` }], isError: true },
          });
        }
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `未支持的方法: ${msg.method}` } });
    } catch (err) {
      if (msg?.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
      }
    }
  });

  rl.on('close', () => process.exit(0));
}
