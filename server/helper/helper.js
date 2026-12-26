// 掌盒电脑助手：在用户电脑上常驻，收到手机「对 Agent 说」里的需求后，唤起用户自己的 Agent（目前支持 WorkBuddy）去做。
// 开启 claude 后，手机上的「电脑 Claude」小应用也通过它使用本机的 Claude Code（见下面「电脑 Claude」一节）。
// 配置 helper/config.json：
//   { "url": "http://你的服务器:3700", "key": "<MCP 密钥>", "agent": "workbuddy",
//     "claude": { "enabled": true, "cwd": "E:/项目目录", "model": "" } }
//   claude.cwd 是新对话的工作目录（默认用户主目录），model 留空用默认模型
// 运行：node helper/helper.js（开机自启见 install.ps1）；查看手机配对码：node helper/helper.js --pair（--new 重新生成）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import * as e2e from './e2e.js';

const DIR = import.meta.dirname;
const cfg = JSON.parse(fs.readFileSync(process.env.PB_HELPER_CONFIG || path.join(DIR, 'config.json'), 'utf8'));
const BASE = cfg.url.replace(/\/$/, '');
const LOG = process.env.PB_HELPER_LOG || path.join(DIR, 'helper.log');
const GAP_MS = 20000; // 两次唤起 Agent 之间至少间隔 20 秒，避免一下子开太多任务

function log(msg) {
  const line = `${new Date().toLocaleString('zh-CN', { hour12: false })}  ${msg}\n`;
  process.stdout.write(line);
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1024 * 1024) fs.renameSync(LOG, `${LOG}.old`);
    fs.appendFileSync(LOG, line);
  } catch {}
}

async function report(id, status, text) {
  try {
    await fetch(`${BASE}/api/helper/requests/${id}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pb-key': cfg.key }, body: JSON.stringify({ status, text }),
    });
  } catch (e) { log(`回报状态失败：${e.message}`); }
}

// 原话原样交给 Agent，只在前面标上来源和需求编号；怎么做、怎么回复由掌盒技能（SKILL.md）说明
function promptFor(r) {
  return `【来自手机掌盒 · 需求 ${r.id}】\n${r.text}`;
}

// 用 WorkBuddy 的任务链接开一个新任务，并带上掌盒技能
function launchWorkBuddy(prompt) {
  const url = `workbuddy://task?action=start&skills=pocketbox&prompt=${encodeURIComponent(prompt).replace(/'/g, '%27')}`;
  return new Promise((resolve, reject) => {
    const p = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { windowsHide: true });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`唤起 WorkBuddy 失败（${code}）`))));
  });
}

const queue = [];
const seen = new Set();
let busy = false;
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const r = queue.shift();
  try {
    log(`唤起 Agent 处理 ${r.id}：${r.text}`);
    if (cfg.agent !== 'workbuddy') throw new Error(`暂不支持的 Agent：${cfg.agent}`);
    await launchWorkBuddy(promptFor(r));
    await report(r.id, 'received', '电脑已收到，正在交给 WorkBuddy 制作');
  } catch (e) {
    log(`处理 ${r.id} 失败：${e.message}`);
    await report(r.id, 'failed', `电脑助手出错：${e.message}`);
  }
  setTimeout(() => { busy = false; pump(); }, GAP_MS);
}

// ---------- 电脑 Claude ----------
// 手机上的「电脑 Claude」通过这里使用本机的 Claude Code，和在电脑上用一样：
//   - 可以接着电脑上任何一个已有对话往下聊（--resume，直接写进原对话），也可以开新对话；
//   - 权限模式和电脑上一样（默认用那个对话最后的模式，手机上可切换）；需要确认的操作转到手机上点「允许 / 拒绝」；
//   - 手机和电脑之间端到端加密（helper/e2e.js），服务器只转发密文。没配对的手机发来的指令一律不执行。
const CLAUDE = cfg.claude?.enabled ? cfg.claude : null;
const SESSION_FILE = process.env.PB_HELPER_SESSION || path.join(DIR, 'claude-session.json');
const SECRET_FILE = process.env.PB_HELPER_SECRET || path.join(DIR, 'pc-secret.json');
const SEEN_FILE = process.env.PB_HELPER_SEEN || path.join(DIR, 'pc-seen.json');
const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const TURN_TIMEOUT = 30 * 60 * 1000;
const PERM_TIMEOUT = 10 * 60 * 1000;
const MAX_AGE = 7 * 86400000; // 超过 7 天的指令不执行
const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const SYSTEM = '用户正通过「掌盒」App 在手机上远程使用你，看到的是手机屏幕。回复尽量简洁，适合手机阅读。';

// 配对码：第一次开启时生成，运行 `node helper/helper.js --pair` 查看（加 --new 重新生成，旧手机需要重新配对）
function loadSecret({ renew = false } = {}) {
  if (!renew) { try { return e2e.decodeCode(JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')).code); } catch {} }
  const secret = e2e.newSecret();
  fs.writeFileSync(SECRET_FILE, JSON.stringify({ code: e2e.encodeCode(secret), createdAt: Date.now() }), { mode: 0o600 });
  return secret;
}
let pcKey = null;
const key = async () => (pcKey ||= await e2e.deriveKey(loadSecret()));

function claudeCommand() {
  if (CLAUDE.command) return CLAUDE.command;
  const npmExe = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return process.platform === 'win32' && fs.existsSync(npmExe) ? npmExe : 'claude';
}
// 当前接着哪个对话：{ sessionId, cwd, title, mode }
const readState = () => { try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch { return {}; } };
const saveState = (s) => fs.writeFileSync(SESSION_FILE, JSON.stringify({ ...s, at: Date.now() }));
const clearState = () => fs.rmSync(SESSION_FILE, { force: true });

// 处理过的消息 id 记在本地，服务器重发旧消息（重放）也不会再执行
const seenIds = new Set((() => { try { return JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')); } catch { return []; } })());
function markSeen(id) {
  seenIds.add(id);
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify([...seenIds].slice(-2000))); } catch {}
}

async function helperPost(p, body) {
  const res = await fetch(`${BASE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pb-key': cfg.key }, body: JSON.stringify(body) });
  return res.status;
}
const pcPost = (id, body) => helperPost(`/api/helper/pc/${id}`, body);
// 进度、回复、确认请求都加密后回传；status 是明文（服务器要知道这一轮做没做完）
const pcReport = async (id, status, data) => pcPost(id, { status, data: await e2e.encrypt(await key(), data, `c2p:${id}`) });

// ---- 电脑上的 Claude Code 对话列表（~/.claude/projects/*/*.jsonl） ----
function readSlice(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}
function sessionInfo(file, stat) {
  const size = stat.size;
  const info = { title: '', cwd: '', mode: '', preview: '' };
  const scan = (text) => {
    for (const line of text.split('\n')) {
      if (!line.startsWith('{')) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'custom-title' && j.customTitle) info.title = j.customTitle;
      else if (j.type === 'agent-name' && j.agentName && !info.title) info.title = j.agentName;
      else if (j.type === 'summary' && j.summary && !info.title) info.title = j.summary;
      if (j.type === 'last-prompt' && j.lastPrompt) info.preview = j.lastPrompt;
      if (j.type === 'relocated' && j.relocatedCwd) info.cwd = j.relocatedCwd;
      else if (j.cwd) info.cwd = j.cwd;
      if (j.permissionMode) info.mode = j.permissionMode;
    }
  };
  const TAIL = 512 * 1024;
  scan(readSlice(file, Math.max(0, size - TAIL), Math.min(size, TAIL)));
  if ((!info.title || !info.cwd) && size > TAIL) {
    const keep = { ...info };
    scan(readSlice(file, 0, 256 * 1024));
    Object.assign(info, Object.fromEntries(Object.entries(keep).filter(([, v]) => v)));
  }
  return info;
}
function listSessions() {
  const root = path.join(CLAUDE_HOME, 'projects');
  const files = [];
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, d);
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) { const p = path.join(dir, f); files.push({ p, stat: fs.statSync(p) }); }
    } catch {}
  }
  const state = readState();
  return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, 50).map(({ p, stat }) => {
    const id = path.basename(p, '.jsonl');
    const i = sessionInfo(p, stat);
    return { id, title: (i.title || i.preview || '（未命名对话）').slice(0, 60), cwd: i.cwd, mode: MODES.includes(i.mode) ? i.mode : 'default', preview: i.preview.slice(0, 80), updatedAt: Math.round(stat.mtimeMs), current: id === state.sessionId };
  }).filter((s) => s.cwd && fs.existsSync(s.cwd)); // 所在文件夹已经删掉的对话接不上了，不显示
}

// 对话的聊天记录（手机上显示，电脑和手机说的都在里面）：把两句用户消息之间 Claude 的文字合成一条回复，工具调用记成步骤
function sessionFile(id) {
  const root = path.join(CLAUDE_HOME, 'projects');
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const f = path.join(root, d, `${id}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}
function userMessage(content) {
  if (typeof content === 'string') return { text: content.startsWith('<') ? '' : content, images: 0 };
  if (!Array.isArray(content) || content.some((b) => b.type === 'tool_result')) return { text: '', images: 0 };
  const text = content.filter((b) => b.type === 'text' && !String(b.text).trimStart().startsWith('<')).map((b) => b.text).join('\n').trim();
  return { text, images: content.filter((b) => b.type === 'image').length };
}
function sessionHistory(id, limit = 40) {
  const file = id && sessionFile(id);
  if (!file) return [];
  const size = fs.statSync(file).size;
  const TAIL = 4 * 1024 * 1024; // 只读最后 4MB，够显示最近的几十轮
  const lines = readSlice(file, Math.max(0, size - TAIL), Math.min(size, TAIL)).split('\n');
  if (size > TAIL) lines.shift(); // 第一行可能被截断
  const items = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if ((j.type !== 'user' && j.type !== 'assistant') || j.isMeta || j.isSidechain) continue;
    const at = Date.parse(j.timestamp) || 0;
    if (j.type === 'user') {
      const { text, images } = userMessage(j.message?.content);
      if (text || images) items.push({ role: 'user', text: text.slice(0, 4000), images, at });
      continue;
    }
    let last = items.at(-1);
    if (last?.role !== 'assistant') { last = { role: 'assistant', text: '', steps: 0, at }; items.push(last); }
    for (const b of j.message?.content || []) {
      if (b.type === 'text' && b.text) last.text = last.text ? `${last.text}\n\n${b.text}` : b.text;
      if (b.type === 'tool_use') last.steps += 1;
    }
    last.at = at;
  }
  return items.filter((x) => x.role === 'user' || x.text || x.steps).slice(-limit)
    .map((x) => (x.text.length > 6000 ? { ...x, text: `…${x.text.slice(-6000)}` } : x));
}

// 电脑上（不是手机发起的）最近有没有在用当前这个对话：对话记录在手机上一轮做完之后又被改过，就算有。
// 返回最后一次改动距今多少毫秒（用电脑自己的时钟算，避免手机和电脑时间不准）
function sessionActivity(state) {
  const f = state.sessionId && sessionFile(state.sessionId);
  if (!f) return { externalAgoMs: null };
  const mtime = fs.statSync(f).mtimeMs;
  const external = mtime > (state.ownMtime || 0) + 1000;
  return { externalAgoMs: external ? Math.max(0, Date.now() - mtime) : null, running: pc.current !== null };
}

// 工具调用在手机上显示成一句话
function describeTool(name, input = {}) {
  const base = (f) => path.basename(String(f || ''));
  const cut = (s, n = 80) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
  if (name === 'Read') return `查看 ${base(input.file_path)}`;
  if (name === 'Grep') return `搜索「${cut(input.pattern, 40)}」`;
  if (name === 'Glob') return `查找 ${cut(input.pattern, 60)}`;
  if (name === 'Bash' || name === 'PowerShell') return `运行命令：${cut(input.command)}`;
  if (name === 'Edit' || name === 'MultiEdit') return `修改 ${base(input.file_path)}`;
  if (name === 'Write') return `写入 ${base(input.file_path)}`;
  if (name === 'WebFetch') return `打开网页 ${cut(input.url)}`;
  if (name === 'WebSearch') return `搜索网页「${cut(input.query, 40)}」`;
  if (name === 'Task' || name === 'Agent') return `派出子任务：${cut(input.description, 40)}`;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return `使用 ${m[1]} 的 ${m[2]}`;
  return `使用 ${name}`;
}
// 确认框里展示的详情：命令全文、改哪个文件、改成什么（截断）
function permDetail(name, input = {}) {
  if (input.command) return String(input.command).slice(0, 2000);
  if (input.file_path && (input.old_string || input.new_string)) return `${input.file_path}\n- ${String(input.old_string || '').slice(0, 600)}\n+ ${String(input.new_string || '').slice(0, 600)}`;
  if (input.file_path) return `${input.file_path}${input.content ? `\n${String(input.content).slice(0, 1200)}` : ''}`;
  return JSON.stringify(input, null, 1).slice(0, 1500);
}

function friendlyError(text) {
  if (/not logged in|\/login|invalid api key|authenticat|oauth|token (has )?expired|session expired/i.test(text)) return '电脑上的 Claude 登录已过期或还没登录：在电脑上打开终端运行 claude，输入 /login 重新登录一次，然后再发';
  if (/ENOENT/.test(text)) return '电脑上没找到 Claude（claude 命令），请先安装 Claude Code，或在 helper/config.json 的 claude.command 里写上路径';
  return text.slice(0, 500);
}

// ---- 权限确认：本机 HTTP 服务（只监听 127.0.0.1），perm-mcp.js 调它，再转到手机 ----
const permToken = crypto.randomBytes(16).toString('hex');
let permPort = 0;
const pendingPerms = new Map(); // permId -> resolve(allow)
const permServer = http.createServer(async (req, res) => {
  const reply = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.method !== 'POST' || req.url !== `/perm/${permToken}`) { res.writeHead(404); return res.end(); }
  let body = '';
  for await (const c of req) body += c;
  let args;
  try { args = JSON.parse(body); } catch { return reply({ behavior: 'deny', message: '请求格式错误' }); }
  const turn = pc.running;
  if (!turn) return reply({ behavior: 'deny', message: '没有正在进行的对话' });
  const perm = { id: crypto.randomBytes(4).toString('hex'), title: describeTool(args.tool_name, args.input), tool: args.tool_name, detail: permDetail(args.tool_name, args.input) };
  const allow = await new Promise((resolve) => {
    const timer = setTimeout(() => done(false), PERM_TIMEOUT);
    const done = (v) => { clearTimeout(timer); pendingPerms.delete(perm.id); turn.perm = null; turn.push(); resolve(v); };
    pendingPerms.set(perm.id, done);
    turn.perm = perm;
    turn.push(true);
  });
  log(`电脑 Claude ${allow ? '允许' : '拒绝'}：${perm.title}`);
  reply(allow ? { behavior: 'allow', updatedInput: args.input } : { behavior: 'deny', message: '用户在手机上拒绝了这个操作' });
});
if (CLAUDE) permServer.listen(0, '127.0.0.1', () => { permPort = permServer.address().port; });

// 跑一轮：返回 { reply, steps, sessionId, error }
function runClaude(turn, text, { sessionId, cwd, mode, images = [] }) {
  const mcp = { mcpServers: { pbperm: { command: process.execPath, args: [path.join(DIR, 'perm-mcp.js')], env: { PB_PERM_URL: `http://127.0.0.1:${permPort}/perm/${permToken}` } } } };
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', mode, '--mcp-config', JSON.stringify(mcp), '--permission-prompt-tool', 'mcp__pbperm__approve',
    '--append-system-prompt', SYSTEM];
  if (CLAUDE.model) args.push('--model', CLAUDE.model);
  if (sessionId) args.push('--resume', sessionId);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(claudeCommand(), [...(CLAUDE.commandArgs || []), ...args], { cwd, windowsHide: true, env: process.env });
    } catch (e) { return resolve({ error: friendlyError(e.message) }); }
    pc.child = child;
    const done = [];
    let partial = '';
    let sid = sessionId;
    let result = null;
    let stderr = '';
    const reply = () => [...done, partial].filter(Boolean).join('\n\n');
    let buf = '';
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.session_id) sid = j.session_id;
        if (j.type === 'stream_event') {
          const ev = j.event || {};
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') partial = '';
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { partial += ev.delta.text; turn.reply = reply(); turn.push(); }
        } else if (j.type === 'assistant') {
          for (const c of j.message?.content || []) {
            if (c.type === 'text' && c.text) { done.push(c.text); partial = ''; }
            if (c.type === 'tool_use') turn.steps.push(describeTool(c.name, c.input));
          }
          turn.reply = reply();
          turn.push();
        } else if (j.type === 'result') result = j;
      }
    });
    child.stderr.on('data', (b) => { stderr = (stderr + b.toString('utf8')).slice(-2000); });
    child.stdin.on('error', () => {});
    const content = [
      ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
      { type: 'text', text: text || '请看图片' },
    ];
    child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
    const timer = setTimeout(() => { pc.timedOut = true; child.kill(); }, TURN_TIMEOUT);
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      pc.child = null;
      const text = reply();
      if (result?.is_error) return resolve({ reply: text, sessionId: sid, error: friendlyError(String(result.result || '出错了')) });
      if (!result) return resolve({ reply: text, sessionId: sid, error: pc.timedOut ? '超过 30 分钟没做完，已停止' : friendlyError(stderr.trim() || `Claude 退出（${code}）`) });
      resolve({ reply: text || String(result.result || ''), sessionId: sid });
    });
  });
}

// 随消息发来的原图（密文，单独存放），只认 jpeg / png / webp / gif
async function fetchImages(id) {
  const res = await fetch(`${BASE}/api/helper/pc/${id}/files`, { headers: { 'x-pb-key': cfg.key } });
  const { files } = await res.json();
  if (!files) return [];
  const { images } = await e2e.decrypt(await key(), files, `files:${id}`);
  return (images || []).filter((x) => /^image\/(jpeg|png|webp|gif)$/.test(x.mediaType) && typeof x.data === 'string').slice(0, 20);
}

const pc = { queue: [], busy: false, current: null, running: null, child: null, cancelled: false, timedOut: false };

// 一轮的进度对象：reply / steps / perm 变了就（节流后）加密回传
function makeTurn(id, session) {
  let timer = null;
  let last = 0;
  const t = {
    reply: '', steps: [], perm: null, session,
    snapshot: () => ({ reply: t.reply, steps: t.steps.slice(-60), perm: t.perm, session: t.session }),
    push(now = false) {
      if (pc.cancelled) return;
      const go = () => { timer = null; last = Date.now(); pcReport(id, 'working', t.snapshot()).catch(() => {}); };
      if (now) { clearTimeout(timer); return go(); }
      if (!timer) timer = setTimeout(go, Math.max(0, 600 - (Date.now() - last)));
    },
    stop() { clearTimeout(timer); },
  };
  return t;
}

async function pcPump() {
  if (pc.busy || !pc.queue.length) return;
  pc.busy = true;
  const turn = pc.queue.shift();
  try {
    let msg;
    try { msg = await e2e.decrypt(await key(), turn.data, `p2c:${turn.id}`); } catch {
      markSeen(turn.id);
      await pcPost(turn.id, { claim: true });
      await pcPost(turn.id, { status: 'failed', error: '电脑无法解开这条消息：手机和电脑的配对码不一致，请在电脑上运行 node helper/helper.js --pair 查看配对码，在手机上重新配对' });
      return;
    }
    if (!Number.isFinite(msg.ts) || Math.abs(Date.now() - msg.ts) > MAX_AGE) { markSeen(turn.id); return; }
    if ((await pcPost(turn.id, { claim: true })) !== 200) return; // 已取消或别的电脑在做
    markSeen(turn.id);
    const state = readState();
    if (msg.type === 'reset') {
      clearState();
      await pcReport(turn.id, 'done', { reply: '好的，下一句开始一个新对话。', session: null });
      return;
    }
    if (msg.type === 'switch') {
      const s = listSessions().find((x) => x.id === msg.sessionId);
      if (!s) { await pcReport(turn.id, 'failed', { error: '电脑上找不到这个对话了' }); return; }
      if (!fs.existsSync(s.cwd)) { await pcReport(turn.id, 'failed', { error: `这个对话所在的文件夹不存在了：${s.cwd}` }); return; }
      saveState({ sessionId: s.id, cwd: s.cwd, title: s.title, mode: s.mode });
      await pcReport(turn.id, 'done', { reply: `已切换到「${s.title}」（${s.cwd}），接下来接着这个对话聊。`, session: { id: s.id, title: s.title, cwd: s.cwd, mode: s.mode } });
      return;
    }
    const mode = MODES.includes(msg.mode) ? msg.mode : (state.mode || 'default');
    const cwd = state.cwd && fs.existsSync(state.cwd) ? state.cwd : (CLAUDE.cwd || os.homedir());
    log(`电脑 Claude 处理 ${turn.id}（${state.title || '新对话'}，${mode}）`);
    Object.assign(pc, { current: turn.id, cancelled: false, timedOut: false });
    const t = makeTurn(turn.id, state.sessionId ? { id: state.sessionId, title: state.title, cwd, mode } : null);
    pc.running = t;
    const images = msg.files ? await fetchImages(turn.id) : [];
    const r = await runClaude(t, String(msg.text || ''), { sessionId: state.sessionId, cwd, mode, images });
    t.stop();
    pc.running = null;
    if (pc.cancelled) return;
    if (r.sessionId && !r.error) {
      const title = state.sessionId === r.sessionId ? state.title : String(msg.text || '').slice(0, 40);
      // 记下这一轮做完时对话记录的修改时间：之后再有改动，就是电脑上（或别处）在用这个对话
      const f = sessionFile(r.sessionId);
      saveState({ sessionId: r.sessionId, cwd, title, mode, ownMtime: f ? fs.statSync(f).mtimeMs : 0 });
      t.session = { id: r.sessionId, title, cwd, mode };
    }
    t.reply = r.reply || t.reply;
    await pcReport(turn.id, r.error ? 'failed' : 'done', { ...t.snapshot(), perm: null, error: r.error || null });
  } catch (e) {
    log(`电脑 Claude 处理 ${turn.id} 失败：${e.message}`);
    await pcPost(turn.id, { status: 'failed', error: `电脑助手出错：${e.message}` }).catch(() => {});
  } finally {
    pc.current = null;
    pc.running = null;
    pc.busy = false;
    pcPump();
  }
}
function pcCancel(id) {
  pc.queue = pc.queue.filter((t) => t.id !== id);
  if (pc.current === id) {
    pc.cancelled = true;
    for (const done of pendingPerms.values()) done(false);
    pc.child?.kill();
    log(`电脑 Claude 已取消 ${id}`);
  }
}
async function pcAnswer({ id, data }) {
  if (pc.current !== id) return;
  try {
    const a = await e2e.decrypt(await key(), data, `ans:${id}`);
    pendingPerms.get(a.permId)?.(a.allow === true);
  } catch { log('收到一条无法解密的确认，已忽略'); }
}
// 手机来要东西：what = 'sessions'（电脑上的对话列表）或 'history'（当前对话的聊天记录）
async function pcList({ reqId, data }) {
  let out = null;
  let error = null;
  try {
    const req = await e2e.decrypt(await key(), data, `list-req:${reqId}`); // 解得开才说明是配对过的手机
    const state = readState();
    const current = state.sessionId ? { id: state.sessionId, title: state.title, cwd: state.cwd, mode: state.mode } : null;
    out = req.what === 'history' ? { history: sessionHistory(state.sessionId), current }
      : req.what === 'activity' ? { activity: sessionActivity(state), current }
      : { sessions: listSessions(), current };
  } catch (e) { error = e.message?.includes('decrypt') || e.name === 'OperationError' ? '电脑无法解开这条请求：手机和电脑的配对码不一致，请重新配对' : `电脑出错：${e.message}`; }
  await helperPost(`/api/helper/pc-list/${reqId}`, error ? { error } : { data: await e2e.encrypt(await key(), out, `list-res:${reqId}`) }).catch(() => {});
}

// 订阅服务器推送（Server-Sent Events），断线自动重连
async function connect() {
  let wait = 5000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/helper/events${CLAUDE ? '?caps=claude' : ''}`, { headers: { 'x-pb-key': cfg.key } });
      if (res.status === 401) { log('MCP 密钥无效，请在掌盒「我的」页面复制最新密钥到 helper/config.json'); await sleep(60000); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      log('已连接掌盒服务器，等待手机上的需求');
      wait = 5000;
      let buf = '';
      for await (const chunk of res.body) {
        buf += Buffer.from(chunk).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event === 'request' && data) {
            const r = JSON.parse(data);
            if (r.status === 'queued' && !seen.has(r.id)) { seen.add(r.id); queue.push(r); pump(); }
          }
          if (event === 'pc' && data && CLAUDE) {
            const t = JSON.parse(data);
            if (t.status === 'queued' && !seenIds.has(t.id) && !pc.queue.some((x) => x.id === t.id)) { pc.queue.push(t); pcPump(); }
          }
          if (event === 'pc-cancel' && data) pcCancel(JSON.parse(data).id);
          if (event === 'pc-answer' && data && CLAUDE) pcAnswer(JSON.parse(data));
          if (event === 'pc-list' && data && CLAUDE) pcList(JSON.parse(data));
        }
      }
      throw new Error('连接已断开');
    } catch (e) {
      log(`${e.message}，${wait / 1000} 秒后重连`);
      await sleep(wait);
      wait = Math.min(wait * 2, 60000);
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.argv.includes('--pair')) {
  // 显示手机配对码（不连服务器）
  const secret = loadSecret({ renew: process.argv.includes('--new') });
  console.log(`\n掌盒「电脑 Claude」配对码：\n\n    ${e2e.encodeCode(secret)}\n\n指纹 ${await e2e.fingerprint(secret)}（手机上配对后显示的指纹应该一样）\n在手机掌盒的「电脑 Claude」里输入这个配对码。不要发给别人：有它就能控制这台电脑。\n`);
  process.exit(0);
}
if (CLAUDE) loadSecret(); // 第一次开启时生成配对码
log(`掌盒电脑助手启动（Agent：${cfg.agent}，服务器：${BASE}${CLAUDE ? `，电脑 Claude：已开启，新对话目录 ${CLAUDE.cwd || os.homedir()}` : ''}）`);
connect();
