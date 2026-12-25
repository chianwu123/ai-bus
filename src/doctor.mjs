import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { VERSION, busHome, loadConfig } from './config.mjs';
import { readDaemonPid } from './store.mjs';

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

export function findInPath(name) {
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      if (exists(full)) return full;
    }
  }
  return null;
}

function appCandidates(names) {
  if (!IS_MAC) return [];
  return ['/Applications', path.join(os.homedir(), 'Applications')]
    .flatMap((root) => names.map((n) => path.join(root, `${n}.app`)));
}

function appVersion(appPath) {
  if (!IS_MAC) return null;
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const probes = [
    ['plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist]],
    ['defaults', ['read', path.join(appPath, 'Contents', 'Info'), 'CFBundleShortVersionString']],
  ];
  for (const [cmd, args] of probes) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && (r.stdout || '').trim()) return r.stdout.trim();
  }
  return null;
}

function cliVersion(bin) {
  if (!bin) return null;
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000 });
  if (r.error) return null;
  const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n')[0];
  return out ? out.slice(0, 100) : null;
}

function checkCodex() {
  const app = appCandidates(['Codex']).find(exists) || null;
  const bundled = app
    ? [path.join(app, 'Contents', 'Resources', 'codex'), path.join(app, 'Contents', 'Resources', 'bin', 'codex')].find(exists) || null
    : null;
  const onPath = findInPath('codex');
  const bin = onPath || bundled;
  const configFile = path.join(os.homedir(), '.codex', 'config.toml');
  const text = readText(configFile);
  return {
    app,
    appVersion: app ? appVersion(app) : null,
    bundled,
    onPath,
    bin,
    cliVersion: cliVersion(bin),
    configFile,
    hasConfig: exists(configFile),
    configured: /mcp_servers\.(ai[_-]bus)/.test(text),
  };
}

function checkDsh() {
  const app = appCandidates(['DeepSeek Harness', 'DeepSeek Harness Desktop', 'dsh', 'DeepSeek']).find(exists) || null;
  const bundled = app
    ? ['Contents/Resources/dsh', 'Contents/Resources/bin/dsh', 'Contents/MacOS/dsh']
      .map((p) => path.join(app, p)).find(exists) || null
    : null;
  const onPath = findInPath('dsh');
  const bin = onPath || bundled;
  const homeDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profilePatch = path.join(homeDir, 'profiles', 'desktop', 'cordis.patch.yml');
  const homePatch = path.join(homeDir, 'cordis.patch.yml');
  const configured = [profilePatch, homePatch].some((f) => /ai[_-]bus|aibus/.test(readText(f)));
  return {
    app,
    appVersion: app ? appVersion(app) : null,
    bundled,
    onPath,
    bin,
    cliVersion: cliVersion(bin),
    homeDir,
    profilePatch,
    homePatch,
    hasConfig: exists(profilePatch) || exists(homePatch),
    configured,
  };
}

function checkGemini() {
  const app = appCandidates(['Gemini']).find(exists) || null;
  const onPath = findInPath('gemini');
  const settings = path.join(os.homedir(), '.gemini', 'settings.json');
  const mcpConfig = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
  const configured = [settings, mcpConfig].some((f) => /ai[_-]bus|aibus/.test(readText(f)));
  return {
    app,
    appVersion: app ? appVersion(app) : null,
    onPath,
    bin: onPath,
    cliVersion: cliVersion(onPath),
    settings,
    mcpConfig,
    hasConfig: exists(settings) || exists(mcpConfig),
    configured,
  };
}

export function collectDoctor({ aibusBin }) {
  return {
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    home: busHome(),
    daemon: readDaemonPid(),
    aibusBin: path.resolve(aibusBin),
    config: loadConfig(),
    codex: checkCodex(),
    dsh: checkDsh(),
    gemini: checkGemini(),
  };
}

function indent(text, pad) {
  return text.split('\n').map((l) => pad + l).join('\n');
}

export function doctorText({ aibusBin }) {
  const r = collectDoctor({ aibusBin });
  const L = [];
  L.push(`ai-bus 体检报告 v${r.version}`);
  L.push(`平台: ${r.platform} ${r.arch} | Node ${r.node} | 数据目录: ${r.home} | 守护进程: ${r.daemon ? `运行中 (pid ${r.daemon.pid})` : '未运行'}`);
  L.push(`aibus 绝对路径: ${r.aibusBin}（MCP 配置里建议直接写这个，GUI 应用启动子进程时不带 shell PATH）`);

  // Codex
  L.push('');
  L.push('── Codex 桌面版 ──');
  L.push(r.codex.app ? `应用: ✅ ${r.codex.app}${r.codex.appVersion ? ` (v${r.codex.appVersion})` : ''}` : '应用: ⚠ 未在 /Applications 或 ~/Applications 找到 Codex.app');
  L.push(r.codex.bin
    ? `无头 CLI: ✅ ${r.codex.bin}${r.codex.cliVersion ? ` (${r.codex.cliVersion})` : ''}`
    : '无头 CLI: ❌ 未找到 codex（Codex 桌面版通常自带于 /Applications/Codex.app/Contents/Resources/codex，也可 brew install codex）');
  L.push(`MCP 配置: ${r.codex.configFile} ${r.codex.hasConfig ? '存在' : '不存在'}${r.codex.configured ? '，已包含 ai_bus ✅' : '，尚未包含 ai_bus'}`);
  if (!r.codex.configured) {
    L.push('  接入方式: 追加到 ~/.codex/config.toml（或在 Codex 应用 设置 → MCP Servers → + 添加）:');
    L.push(indent(`[mcp_servers.ai_bus]\ncommand = "${r.aibusBin}"\nargs = ["mcp"]\nenv = { AI_BUS_AGENT = "codex" }`, '    '));
  }
  L.push(`  唤醒命令 cmd: ${JSON.stringify([r.codex.bin || 'codex', 'exec', '{prompt}'])}`);
  L.push('  提示: 需要自动改文件可在 exec 后加 --full-auto 或 --sandbox workspace-write；先手动跑一次 `codex exec "回复 OK"` 确认已登录');

  // DSH
  L.push('');
  L.push('── DeepSeek Harness（dsh）──');
  L.push(r.dsh.app ? `应用: ✅ ${r.dsh.app}${r.dsh.appVersion ? ` (v${r.dsh.appVersion})` : ''}` : '应用: ⚠ 未找到 DeepSeek Harness.app');
  L.push(r.dsh.bin
    ? `无头 CLI: ✅ ${r.dsh.bin}${r.dsh.cliVersion ? ` (${r.dsh.cliVersion})` : ''}`
    : '无头 CLI: ❌ 未找到 dsh（可 npm i -g @deepseek-ai/dsh，或用 npx @deepseek-ai/dsh）');
  L.push(`MCP 配置: ${r.dsh.profilePatch} ${r.dsh.hasConfig ? '存在' : '不存在'}${r.dsh.configured ? '，已包含 ai-bus ✅' : '，尚未包含 ai-bus'}`);
  if (!r.dsh.configured) {
    L.push('  接入方式: 应用内 插件 → 实验性插件 → 开启「连接器」→ 添加 MCP 服务器（本地命令 stdio）:');
    L.push(indent(`命令: ${r.aibusBin}\n参数: mcp\n环境变量: AI_BUS_AGENT=dps`, '    '));
    L.push('  也可在「连接器」里从 ~/.codex/config.toml 一键导入，再手动补上 AI_BUS_AGENT=dps');
  }
  L.push(`  唤醒命令 cmd: ${JSON.stringify([r.dsh.bin || 'dsh', '--profile', 'headless', '{prompt}'])}`);
  L.push('  提示: headless 需要模型凭据（DEEPSEEK_API_KEY 或 headless profile 已配置模型）；先跑 `dsh --profile headless "回复 OK"` 验证');

  // Gemini
  L.push('');
  L.push('── Gemini（Mac 应用）──');
  L.push(r.gemini.app ? `应用: ✅ ${r.gemini.app}${r.gemini.appVersion ? ` (v${r.gemini.appVersion})` : ''}` : '应用: ⚠ 未找到 Gemini.app');
  L.push(r.gemini.bin
    ? `无头 CLI: ✅ ${r.gemini.bin}${r.gemini.cliVersion ? ` (${r.gemini.cliVersion})` : ''}`
    : '无头 CLI: ❌ 未找到 gemini（npm i -g @google/gemini-cli，首次运行 `gemini` 登录与桌面版同一 Google 账号）');
  L.push(`MCP 配置: ${r.gemini.settings} / ${r.gemini.mcpConfig} ${r.gemini.hasConfig ? '存在' : '均不存在'}${r.gemini.configured ? '，已包含 ai-bus ✅' : '，尚未包含 ai-bus'}`);
  L.push('  说明: Gemini 桌面版的自定义 MCP 目前只随 Spark 推出（v1.80+、Google AI Ultra、美区 beta）；应用里没有 MCP 入口就跳过接入，直接靠无头孪生 + 标记协议');
  if (!r.gemini.configured) {
    L.push('  若你的 Gemini 支持 MCP，合并到 ~/.gemini/settings.json:');
    L.push(indent(JSON.stringify({
      mcpServers: { 'ai-bus': { command: r.aibusBin, args: ['mcp'], env: { AI_BUS_AGENT: 'gemini' } } },
    }, null, 2), '    '));
  }
  L.push(`  唤醒命令 cmd: ${JSON.stringify([r.gemini.bin || 'gemini', '-p', '{prompt}'])}`);
  L.push('  提示: 先运行 `gemini` 完成登录；需要自动执行工具可加 --yolo');

  L.push('');
  L.push('── 下一步 ──');
  L.push('1. 把上面能用的 MCP 配置加进对应应用并重启应用（Gemini 不支持 MCP 就跳过）');
  L.push(`2. 编辑 ${path.join(r.home, 'agents.json')}：把每家的「唤醒命令 cmd」填进去，并把 enabled 改成 true`);
  L.push('3. 分别手动跑一次各家的唤醒命令（把 {prompt} 换成 "回复 OK"）确认已登录、能跑通');
  L.push('4. aibus watch --daemon 启动守护进程');
  L.push('5. 试一条: aibus handoff --to codex --title "测试" --brief "回复 OK" --agent owner');
  return L.join('\n');
}
