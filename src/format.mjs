export function fmtMessage(m) {
  const time = (m.ts || '').slice(11, 19);
  const kind = { handoff: ' [交接]', result: ' [结果]', system: ' [系统]' }[m.kind] || '';
  const to = m.to ? ` → ${m.to}` : '';
  const task = m.task ? ` (${m.task})` : '';
  return `${time} [${m.thread || ''}] ${m.from}${to}${kind}${task}: ${m.text}`;
}

export function fmtRoom(r) {
  const last = r.last
    ? `${r.last.from}: ${String(r.last.text).replace(/\s+/g, ' ').slice(0, 60)}`
    : '（空）';
  return `- ${r.id} | 消息 ${r.message_count} | 未读 ${r.unread} | 最后: ${last}`;
}

const STATUS_TAG = {
  pending: '⏳待处理',
  running: '▶进行中',
  done: '✅完成',
  failed: '❌失败',
  blocked: '⛔阻塞',
  cancelled: '⏹取消',
};

export function fmtTask(t) {
  const lines = [
    `${t.id} ${STATUS_TAG[t.status] || t.status} ${t.from} → ${t.to} | ${t.title} | 接力深度 ${t.hops} | 尝试 ${t.attempts}${t.relay === false ? ' | 不自动接力' : ''}`,
    `  说明: ${t.brief}`,
  ];
  if (t.context?.length) lines.push(`  上下文: ${t.context.join(', ')}`);
  if (t.result) lines.push(`  结果: ${t.result}`);
  if (t.error) lines.push(`  错误: ${t.error}`);
  return lines.join('\n');
}

export function fmtStatus(s) {
  const lines = [];
  lines.push(`身份: ${s.agent}（由 AI_BUS_AGENT 或 --agent 指定）`);
  lines.push(`数据目录: ${s.home}`);
  lines.push(`守护进程: ${s.daemon ? `运行中 (pid ${s.daemon.pid})` : '未运行'}`);
  lines.push('已配置的 AI:');
  for (const [name, a] of Object.entries(s.config.agents)) {
    const cmd = (a.cmd || []).join(' ').replace('{prompt}', '…');
    const mode = a.human ? '人类' : (a.enabled === false ? '自动执行:关' : `自动执行:开 (${cmd})`);
    lines.push(`  - ${name}: ${a.desc || ''} [${mode}]`);
  }
  lines.push('会话:');
  if (!s.threads.length) lines.push('  （暂无）');
  for (const r of s.threads) lines.push('  ' + fmtRoom(r));
  lines.push('指派给我的进行中任务:');
  if (!s.myTasks.length) lines.push('  （无）');
  for (const t of s.myTasks) lines.push('  ' + fmtTask(t).split('\n')[0]);
  return lines.join('\n');
}
