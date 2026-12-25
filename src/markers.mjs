import * as bus from './bus.mjs';

// 纯聊天场景的兜底协议：AI 在回复里输出 @@aibus {json} @@end 标记块，由桥/守护进程代为执行
const BLOCK_RE = /@@aibus\s*([\s\S]*?)\s*@@end/g;

function stripFence(s) {
  return s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

export function parseMarkers(text) {
  const src = String(text ?? '');
  const actions = [];
  const errors = [];
  const re = new RegExp(BLOCK_RE.source, 'g');
  let m;
  while ((m = re.exec(src))) {
    const raw = m[1].trim();
    try {
      const obj = JSON.parse(stripFence(raw));
      if (!obj || typeof obj !== 'object' || typeof obj.action !== 'string') {
        errors.push(`标记块缺少 action 字段: ${raw.slice(0, 80)}`);
        continue;
      }
      actions.push(obj);
    } catch {
      errors.push(`标记块不是合法 JSON: ${raw.slice(0, 80)}`);
    }
  }
  const cleanText = src.replace(new RegExp(BLOCK_RE.source, 'g'), '').replace(/\n{3,}/g, '\n\n').trim();
  return { actions, errors, cleanText };
}

function resolveTaskId(agent, explicit, ambient) {
  if (explicit) return explicit;
  if (ambient) return ambient;
  const open = bus.listTasks().filter((t) => t.to === agent && ['pending', 'running'].includes(t.status));
  if (open.length) return open[open.length - 1].id;
  throw new Error('未指定 task_id，且没有指派给该 AI 的待处理/进行中任务');
}

export function executeMarkers({ agent, text, taskId, thread }) {
  const { actions, errors, cleanText } = parseMarkers(text);
  const executed = [];
  for (const a of actions) {
    try {
      switch (a.action) {
        case 'send': {
          const m = bus.send({ agent, thread: a.thread || thread, text: a.text, to: a.to });
          executed.push(`send → [${m.thread}] ${m.id}`);
          break;
        }
        case 'handoff': {
          const t = bus.handoff({
            agent,
            to: a.to,
            title: a.title,
            brief: a.brief,
            context: a.context || [],
            thread: a.thread || thread,
            relay: a.relay !== false,
          });
          executed.push(`handoff → ${t.id} (${t.from} → ${t.to}, ${t.status})`);
          break;
        }
        case 'claim': {
          const t = bus.claim({ agent, taskId: resolveTaskId(agent, a.task_id, taskId) });
          executed.push(`claim → ${t.id} (${t.status})`);
          break;
        }
        case 'done': {
          const t = bus.done({
            agent,
            taskId: resolveTaskId(agent, a.task_id, taskId),
            result: a.result || cleanText.slice(-500) || '完成',
          });
          executed.push(`done → ${t.id}`);
          break;
        }
        case 'fail': {
          const t = bus.fail({ agent, taskId: resolveTaskId(agent, a.task_id, taskId), reason: a.reason || '未说明原因' });
          executed.push(`fail → ${t.id}`);
          break;
        }
        default:
          errors.push(`不支持的 action: ${a.action}`);
      }
    } catch (e) {
      errors.push(`${a.action} 执行失败: ${e.message}`);
    }
  }
  return { executed, errors, cleanText };
}
