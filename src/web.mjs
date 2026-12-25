import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { busHome, loadConfig } from './config.mjs';
import { readDaemonPid } from './store.mjs';
import * as bus from './bus.mjs';

const UI_FILE = fileURLToPath(new URL('./ui.html', import.meta.url));

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : (process.platform === 'win32' ? 'cmd' : 'xdg-open');
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
  } catch { /* 打开失败不影响服务 */ }
}

export function startWeb({ port = 8787, host = '127.0.0.1', open = false } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = fs.readFileSync(UI_FILE, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const cfg = loadConfig();
        return sendJson(res, 200, {
          daemon: readDaemonPid(),
          home: busHome(),
          agents: cfg.agents,
          threads: bus.allThreads(),
          tasks: bus.listTasks().slice().reverse(),
          server_time: new Date().toISOString(),
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/messages') {
        const thread = url.searchParams.get('thread') || 'general';
        const after = Number(url.searchParams.get('after') || 0);
        return sendJson(res, 200, bus.threadMessages(thread, { after }));
      }
      if (req.method === 'POST' && url.pathname === '/api/send') {
        const body = await readBody(req);
        const message = bus.send({ agent: 'owner', thread: body.thread, text: body.text, to: body.to || undefined });
        return sendJson(res, 200, { ok: true, message });
      }
      if (req.method === 'POST' && url.pathname === '/api/handoff') {
        const body = await readBody(req);
        const task = bus.handoff({
          agent: 'owner',
          to: body.to,
          title: body.title,
          brief: body.brief,
          context: Array.isArray(body.context) ? body.context : [],
          thread: body.thread,
        });
        return sendJson(res, 200, { ok: true, task, daemon: readDaemonPid() });
      }
      if (req.method === 'POST' && url.pathname === '/api/task') {
        const body = await readBody(req);
        if (body.action === 'done') {
          const task = bus.done({ agent: 'owner', taskId: body.task_id, result: body.text || '主人手动标记完成' });
          return sendJson(res, 200, { ok: true, task });
        }
        if (body.action === 'fail') {
          const task = bus.fail({ agent: 'owner', taskId: body.task_id, reason: body.text || '主人手动标记失败' });
          return sendJson(res, 200, { ok: true, task });
        }
        return sendJson(res, 400, { ok: false, error: `未知 action: ${body.action}` });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  });

  server.on('error', (err) => {
    console.error(`ai-bus 控制台启动失败: ${err.message}`);
    process.exitCode = 1;
  });

  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const url = `http://${shown}:${port}`;
    console.log(`ai-bus 控制台: ${url}`);
    console.log('按 Ctrl+C 停止');
    if (open) openBrowser(url);
  });

  return server;
}
