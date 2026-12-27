// 掌盒 PocketBox 服务（多用户版）
//   /           —— 手机端容器，手机号验证码登录
//   /api/auth/* —— 获取验证码、登录、退出
//   /api/*      —— 手机端数据接口，凭登录会话（x-pb-session 请求头）访问
//   /mcp        —— 给 Agent 用的 MCP 接口，凭每个用户自己的 MCP 密钥（x-pb-key 请求头）访问
import './lib/env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as store from './lib/store.js';
import * as db from './lib/db.js';
import * as auth from './lib/auth.js';
import { smsMode } from './lib/sms.js';
import { createMcpServer } from './lib/mcp.js';
import { planOf, limitsFor } from './lib/plans.js';
import * as usage from './lib/usage.js';
import { WIDGET_KEY, normalizeWidget, listWidgets } from './lib/widget.js';
import { isAdmin, handleAdmin } from './lib/admin.js';
import * as requests from './lib/requests.js';
import * as shares from './lib/shares.js';
import * as agent from './lib/agent.js';
import * as payments from './lib/payments.js';
import * as pcchat from './lib/pcchat.js';
import { publicFetch } from './lib/netguard.js';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3700);
const PUBLIC_URL = (process.env.PB_PUBLIC_URL || '').replace(/\/$/, '');
// 放在 nginx 等反向代理后面时打开，才能从 X-Real-IP 拿到真实客户端 IP（用于频率限制）
const TRUST_PROXY = process.env.PB_TRUST_PROXY === '1';
const PUBLIC = path.resolve('public');
// App（Capacitor 外壳）里的页面来自这些本地源，需要跨域访问接口。认证靠请求头里的令牌，不用 cookie。
const CORS_ORIGINS = new Set((process.env.PB_CORS_ORIGINS || 'http://localhost,https://localhost,capacitor://localhost').split(',').map((s) => s.trim()));

// ---------- 实时事件（SSE），按用户分组推送 ----------
const clients = new Map(); // uid -> Set<res>
function broadcastTo(uid, event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients.get(uid) || []) res.write(frame);
}
// 电脑助手的连接（同样按用户分组）：手机上提了需求，就推给这个用户在线的电脑助手
const helpers = new Map(); // uid -> Set<res>
function sendSse(set, event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set || []) res.write(frame);
}
// 分享功能内测期间只对管理员开放；PB_SHARE_OPEN=1 后所有用户可用（需先办好 ICP 备案等）
const canShare = (user) => isAdmin(user) || process.env.PB_SHARE_OPEN === '1';
// 云端 AI（内置 Agent）同理：需完成生成式 AI 服务上线登记后才能用 PB_AGENT_OPEN=1 对所有人开放
// 付费开通会员：同样先只对管理员开放，正式商户号接好后 PB_PAY_OPEN=1
const canPay = (user) => payments.channels().length > 0 && (isAdmin(user) || process.env.PB_PAY_OPEN === '1');
const canUseAgent = (user) => agent.agentConfigured() && (isAdmin(user) || process.env.PB_AGENT_OPEN === '1');
const helperOnline = (uid) => (helpers.get(uid)?.size || 0) > 0;
// 电脑 Claude：电脑助手连接时带上 caps=claude（用户在 helper/config.json 里开启）才算能用
const helperCaps = new WeakMap(); // res -> Set<能力>
const claudeHelpers = (uid) => [...(helpers.get(uid) || [])].filter((r) => helperCaps.get(r)?.has('claude'));
const pcStatus = (uid) => ({ online: claudeHelpers(uid).length > 0, helperOnline: helperOnline(uid) });
// 一轮对话只交给一个电脑助手（同一账号开了多台电脑时取最早连上的那台）
const sendPcToHelper = (uid, event, data) => { const [h] = claudeHelpers(uid); if (h) sendSse([h], event, data); return !!h; };
// 手机要电脑上的对话列表：转给电脑助手，等它回传（密文）后再回复手机，最多等 15 秒
const pcLists = new Map(); // reqId -> { uid, resolve }
function askPcList(uid, reqId, data) {
  return new Promise((resolve) => {
    if (!sendPcToHelper(uid, 'pc-list', { reqId, data })) return resolve({ error: '电脑离线' });
    const timer = setTimeout(() => { pcLists.delete(reqId); resolve({ error: '电脑没有响应' }); }, 15000);
    pcLists.set(reqId, { uid, resolve: (r) => { clearTimeout(timer); pcLists.delete(reqId); resolve(r); } });
  });
}

// 「电脑 Claude」是系统内置的小应用：电脑助手开启 Claude 后自动放到用户桌面，页面有更新时同步
async function ensurePcApp(user) {
  const us = store.forUser(user.uid, limitsFor(user));
  const html = fs.readFileSync(path.resolve(pcchat.appHtmlFile), 'utf8');
  const cur = await us.getApp(pcchat.APP_ID);
  if (cur && cur.html === html) return;
  await us.saveApp({ id: pcchat.APP_ID, name: '电脑 Claude', icon: '💻', description: '在手机上使用自己电脑里的 Claude Code：接着电脑上的对话聊，需要确认的操作在手机上点允许。和电脑端到端加密', html }, { system: true });
  broadcastTo(user.uid, 'apps', { id: pcchat.APP_ID, action: 'publish' });
}
setInterval(() => {
  for (const set of [...clients.values(), ...helpers.values()]) for (const res of set) res.write(': ping\n\n');
}, 25000).unref();

// ---------- 小工具 ----------
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readBody(req, limit = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new auth.AuthError('请求体过大', 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try { return text ? JSON.parse(text) : {}; } catch { throw new auth.AuthError('请求格式错误'); }
}

const clientIp = (req) => (TRUST_PROXY && req.headers['x-real-ip']) || req.socket.remoteAddress || '';
const baseUrl = (req) => PUBLIC_URL || `http://${req.headers.host}`;

// 小应用的网络请求代理：只允许访问公网，防止被拿来探测内网（包括云服务器的元数据服务和本服务自己）。
// 按用户每天的次数和流量计量，超额拒绝。
async function proxyFetch(user, { url, method = 'GET', headers = {}, body }) {
  await usage.checkFetch(user.uid, limitsFor(user), (msg) => new auth.AuthError(msg, 429));
  await usage.add(user.uid, 'fetchCount');
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new auth.AuthError('只支持 http/https');
  const resp = await publicFetch(target, { method, headers, body });
  await usage.add(user.uid, 'fetchBytes', resp.bytes);
  return { status: resp.status, ok: resp.ok, contentType: resp.contentType, body: resp.body };
}

// ---------- 新用户的示例小应用 ----------
async function seedSamples(userStore) {
  if (!(await userStore.isEmpty())) return;
  const dir = path.resolve('samples');
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'samples.json'), 'utf8'));
  // 倒序保存，让列表第一个排在手机桌面最前面
  for (const s of list.slice().reverse()) {
    await userStore.saveApp({ ...s, html: fs.readFileSync(path.join(dir, s.file), 'utf8') });
    for (const [k, v] of Object.entries(s.data || {})) await userStore.kvSet(s.id, k, v);
  }
  // 桌面顺序和示例列表一致
  await userStore.setLayout(list.map((s) => ({ type: 'app', id: s.id })));
}

// ---------- 路由 ----------
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };
const STATIC_FILES = new Set(['/index.html', '/app.js', '/app.css', '/manifest.webmanifest', '/icon.svg', '/terms.html', '/privacy.html', '/admin.html', '/get.html']);

async function handleMcp(req, res, user) {
  const server = createMcpServer({ uid: user.uid, store: store.forUser(user.uid, limitsFor(user)), broadcast: (e, d) => broadcastTo(user.uid, e, d) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, await readBody(req));
}

async function handleAuth(req, res, p) {
  const ip = clientIp(req);
  if (p === '/api/auth/code') {
    const { phone } = await readBody(req, 4096);
    await auth.requestCode(phone, ip);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/auth/login') {
    const { phone, code, agreed } = await readBody(req, 4096);
    const { user, isNew } = await auth.verifyCode(phone, code, ip, { agreed: agreed === true });
    if (isNew) await seedSamples(store.forUser(user.uid));
    return send(res, 200, { token: await auth.createSession(user.uid), isNew });
  }
  if (p === '/api/auth/link') {
    const { token } = await readBody(req, 4096);
    const { user, isNew } = await auth.verifyLoginLink(token, ip);
    if (isNew) await seedSamples(store.forUser(user.uid));
    return send(res, 200, { token: await auth.createSession(user.uid), isNew });
  }
  if (p === '/api/auth/logout') {
    await auth.deleteSession(req.headers['x-pb-session']);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'not found' });
}

// ---------- 分享（公开部分，不需要登录；登录了会带上会话，用于收藏和防刷） ----------
const escHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
async function sendSharePage(res, id) {
  const s = await shares.get(id);
  const live = shares.isLive(s);
  const title = live ? `${s.icon} ${s.name}` : '分享已失效';
  const desc = live ? (s.description || '用掌盒打开这个小应用') : '这个分享已失效或正在审核';
  const html = fs.readFileSync(path.join(PUBLIC, 'share.html'), 'utf8')
    .replaceAll('{{TITLE}}', escHtml(title)).replaceAll('{{DESC}}', escHtml(desc));
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
  res.end(html);
}

// 举报频率限制：每个 IP 每小时最多 20 次
const reportHits = new Map();
function limitReports(ip) {
  const now = Date.now();
  const hits = (reportHits.get(ip) || []).filter((t) => now - t < 3600000);
  if (hits.length >= 20) throw new auth.AuthError('操作太频繁，请稍后再试', 429);
  reportHits.set(ip, [...hits, now]);
}
const viewerKey = (req, user) => (user ? user.uid : `ip:${crypto.createHash('sha256').update(clientIp(req)).digest('hex').slice(0, 16)}`);

async function handleSharePublic(req, res, p) {
  const m = p.match(/^\/api\/share\/([a-z0-9]{10})(\/report|\/fork)?$/);
  if (!m) return send(res, 404, { error: 'not found' });
  const [, id, sub] = m;
  const user = await auth.userFromSession(req.headers['x-pb-session']);
  const s = await shares.get(id);
  if (!sub && req.method === 'GET') {
    if (!shares.isLive(s)) {
      const why = !s ? '分享不存在' : { pending: '这个小应用正在审核，稍后再来看看', rejected: '这个小应用未通过审核', withdrawn: '作者已取消分享', banned: '这个小应用因违规已被下架' }[s.status];
      return send(res, 404, { error: why || '分享已失效', status: s?.status || 'missing' });
    }
    await shares.recordView(id, viewerKey(req, user));
    const mine = user ? (await store.forUser(user.uid).listApps()).find((a) => a.forkedFrom === id) : null;
    return send(res, 200, { ...shares.publicInfo(await shares.get(id)), html: await shares.getHtml(id), favorited: mine ? mine.id : null, isOwner: !!user && user.uid === s.ownerUid });
  }
  if (sub === '/report' && req.method === 'POST') {
    limitReports(clientIp(req));
    const { reason, detail } = await readBody(req, 4096);
    return send(res, 200, await shares.report(id, { reason, detail, reporter: viewerKey(req, user) }));
  }
  if (sub === '/fork' && req.method === 'POST') {
    if (!user) return send(res, 401, { error: '请先登录掌盒' });
    const r = await shares.fork(id, user.uid, store.forUser(user.uid, limitsFor(user)));
    if (!r.already) broadcastTo(user.uid, 'apps', { id: r.app.id, action: 'publish' });
    return send(res, 200, { appId: r.app.id, already: r.already });
  }
  return send(res, 404, { error: 'not found' });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p.startsWith('/api/') && CORS_ORIGINS.has(req.headers.origin)) {
    res.setHeader('access-control-allow-origin', req.headers.origin);
    res.setHeader('vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, PUT, DELETE',
        'access-control-allow-headers': 'content-type, x-pb-session',
        'access-control-max-age': '600',
      });
      return res.end();
    }
  }

  if (p === '/mcp') {
    // 密钥放 x-pb-key 或标准的 Authorization: Bearer 都行（豆包等客户端的示例只有后一种）
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
    const user = await auth.findUserByMcpKey(req.headers['x-pb-key'] || bearer);
    if (!user) return send(res, 401, { error: 'MCP 密钥无效，请在掌盒「我的」页面查看' });
    if (req.method !== 'POST') return send(res, 405, { error: '本服务为无状态模式，仅支持 POST' });
    return handleMcp(req, res, user);
  }

  if (req.method === 'GET' && (p === '/' || p === '/admin' || p === '/get' || STATIC_FILES.has(p))) {
    const file = path.join(PUBLIC, p === '/' ? 'index.html' : p === '/admin' ? 'admin.html' : p === '/get' ? 'get.html' : p);
    return send(res, 200, fs.readFileSync(file), STATIC_TYPES[path.extname(file)]);
  }

  // 安卓安装包 / 界面包下载（文件放在 data/downloads/，由管理脚本 release、release-ui 命令放进去）
  const dl = p.match(/^\/download\/(zhanghe-[0-9.]+\.apk|ui-[0-9]+\.zip)$/);
  if (dl && req.method === 'GET') {
    const file = path.join(store.ROOT, 'downloads', dl[1]);
    if (!fs.existsSync(file)) return send(res, 404, { error: '文件不存在' });
    const type = dl[1].endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/zip';
    const size = fs.statSync(file).size;
    // 手机网络容易断：支持从断点接着下（Range: bytes=N-）
    const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range || '')?.[1] ?? NaN);
    if (Number.isInteger(from) && from > 0 && from < size) {
      res.writeHead(206, { 'content-type': type, 'content-length': size - from, 'content-range': `bytes ${from}-${size - 1}/${size}`, 'accept-ranges': 'bytes' });
      return fs.createReadStream(file, { start: from }).pipe(res);
    }
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes', 'content-disposition': `attachment; filename="${dl[1]}"` });
    return fs.createReadStream(file).pipe(res);
  }
  // 分享页：/s/<id>，任何人（包括微信里）都能打开
  const sp = p.match(/^\/s\/([a-z0-9]{10})$/);
  if (sp && req.method === 'GET') return sendSharePage(res, sp[1]);

  if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
  if (p.startsWith('/api/share/')) return handleSharePublic(req, res, p);
  if (p === '/api/auth/mode' && req.method === 'GET') return send(res, 200, { mode: auth.linkOnly ? 'link' : 'phone' });
  if (p.startsWith('/api/auth/') && req.method === 'POST') return handleAuth(req, res, p);

  // 电脑助手：用 MCP 密钥认证（它是本机程序，不是浏览器）
  if (p.startsWith('/api/helper/')) {
    const owner = await auth.findUserByMcpKey(req.headers['x-pb-key']);
    if (!owner) return send(res, 401, { error: 'MCP 密钥无效' });
    if (p === '/api/helper/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('event: hello\ndata: {}\n\n');
      const caps = new Set((url.searchParams.get('caps') || '').split(',').filter((c) => c === 'claude'));
      helperCaps.set(res, caps);
      const firstClaude = caps.has('claude') && !claudeHelpers(owner.uid).length;
      if (!helpers.has(owner.uid)) helpers.set(owner.uid, new Set());
      helpers.get(owner.uid).add(res);
      broadcastTo(owner.uid, 'helper', { online: true });
      for (const r of (await requests.pending(owner.uid)).reverse()) sendSse([res], 'request', r); // 离线期间排队的需求
      if (caps.has('claude')) {
        broadcastTo(owner.uid, 'pc-status', pcStatus(owner.uid));
        ensurePcApp(owner).catch((e) => console.error('安装电脑 Claude 小应用失败', e.message));
        if (firstClaude) for (const t of await pcchat.pending(owner.uid)) sendSse([res], 'pc', t); // 电脑离线期间发的消息
      }
      req.on('close', async () => {
        helpers.get(owner.uid)?.delete(res);
        broadcastTo(owner.uid, 'helper', { online: helperOnline(owner.uid) });
        if (!caps.has('claude')) return;
        broadcastTo(owner.uid, 'pc-status', pcStatus(owner.uid));
        if (!claudeHelpers(owner.uid).length) {
          for (const t of await pcchat.failWorking(owner.uid, '电脑助手断开了，这条没做完').catch(() => [])) broadcastTo(owner.uid, 'pc', t);
        }
      });
      return;
    }
    const hm = p.match(/^\/api\/helper\/requests\/(r_[a-f0-9]{10})$/);
    if (hm && req.method === 'POST') {
      const { status, text } = await readBody(req, 4096);
      if (!['received', 'failed'].includes(status)) return send(res, 400, { error: '电脑助手只能标记已接收或失败' });
      const r = await requests.update(owner.uid, hm[1], { status, text });
      broadcastTo(owner.uid, 'request', r);
      return send(res, 200, r);
    }
    const lm = p.match(/^\/api\/helper\/pc-list\/(l_[a-f0-9]{10})$/);
    if (lm && req.method === 'POST') {
      const { data, error } = await readBody(req, 512 * 1024);
      const w = pcLists.get(lm[1]);
      if (!w || w.uid !== owner.uid) return send(res, 404, { error: '请求不存在或已超时' });
      w.resolve(error ? { error: String(error).slice(0, 300) } : { data: String(data || '') });
      return send(res, 200, { ok: true });
    }
    const fm = p.match(/^\/api\/helper\/pc\/(p_[a-f0-9]{10})\/files$/);
    if (fm && req.method === 'GET') return send(res, 200, { files: await pcchat.getFiles(owner.uid, fm[1]) });
    const pm = p.match(/^\/api\/helper\/pc\/(p_[a-f0-9]{10})$/);
    if (pm && req.method === 'POST') {
      const body = await readBody(req, 512 * 1024);
      // 开始处理前先认领：只有还在排队的才能认领，避免两台电脑重复做、或做已取消的
      if (body.claim && !(await pcchat.claim(owner.uid, pm[1]))) return send(res, 409, { error: '这条消息已被处理或已取消' });
      const t = await pcchat.update(owner.uid, pm[1], body);
      broadcastTo(owner.uid, 'pc', t);
      return send(res, 200, t);
    }
    return send(res, 404, { error: 'not found' });
  }

  // App 启动时检查更新（不需要登录）：安装包 app-latest.json，界面热更新 ui-latest.json
  const latestFile = { '/api/app/latest': 'app-latest.json', '/api/ui/latest': 'ui-latest.json' }[p];
  if (latestFile && req.method === 'GET') {
    const latest = store.readJson(path.join(store.ROOT, latestFile), null);
    if (!latest) return send(res, 200, {});
    return send(res, 200, { ...latest, url: latest.url.startsWith('/') ? `${baseUrl(req)}${latest.url}` : latest.url });
  }

  // 支付平台的异步通知（不需要登录，靠验签）。微信支付 / 支付宝接入前一律拒绝。
  const notify = p.match(/^\/api\/pay\/notify\/([a-z]+)$/);
  if (notify && req.method === 'POST') return send(res, 501, { error: `支付通道 ${notify[1]} 尚未接入` });

  // 以下接口都要登录。EventSource 不能带请求头，所以 /api/events 允许把会话令牌放在查询参数里。
  const token = req.headers['x-pb-session'] || (p === '/api/events' ? url.searchParams.get('s') : null);
  const user = await auth.userFromSession(token);
  if (!user) return send(res, 401, { error: '请先登录' });
  const limits = limitsFor(user);
  const us = store.forUser(user.uid, limits);

  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(user)) return send(res, 403, { error: '没有管理权限' });
    const r = await handleAdmin(user, req.method, p, url.searchParams, (limit) => readBody(req, limit));
    return r ? send(res, r.status, r.body) : send(res, 404, { error: 'not found' });
  }

  if (p === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('event: hello\ndata: {}\n\n');
    if (!clients.has(user.uid)) clients.set(user.uid, new Set());
    clients.get(user.uid).add(res);
    req.on('close', () => {
      const set = clients.get(user.uid);
      set?.delete(res);
      if (set && !set.size) clients.delete(user.uid);
    });
    return;
  }

  if (p === '/api/me' && req.method === 'GET') {
    const plan = planOf(user);
    return send(res, 200, {
      phone: auth.maskPhone(user.phone), mcpKey: user.mcpKey, mcpUrl: `${baseUrl(req)}/mcp`, createdAt: user.createdAt, smsMode,
      plan: { key: plan, name: limits.name, expiresAt: plan === 'member' ? user.planExpiresAt : null },
      apps: { count: (await us.listApps()).length, max: limits.maxApps },
      isAdmin: isAdmin(user),
      features: { share: canShare(user), agent: canUseAgent(user), pay: canPay(user) },
    });
  }
  if (p === '/api/me/mcp-key' && req.method === 'POST') return send(res, 200, { mcpKey: await auth.rotateMcpKey(user.uid) });
  if (p === '/api/me' && req.method === 'DELETE') {
    const { confirm } = await readBody(req, 1024);
    if (confirm !== '注销') return send(res, 400, { error: '请输入「注销」确认' });
    await auth.deleteUser(user.uid);
    await shares.removeByOwner(user.uid);
    await shares.forgetFavorites(user.uid);
    await store.deleteUserData(user.uid);
    for (const r of clients.get(user.uid) || []) r.end();
    clients.delete(user.uid);
    console.log(`[账号] ${auth.maskPhone(user.phone)} 已注销`);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/apps' && req.method === 'GET') return send(res, 200, await us.listApps());
  if (p === '/api/layout' && req.method === 'GET') return send(res, 200, await us.getLayout());
  if (p === '/api/layout' && req.method === 'PUT') {
    const { items } = await readBody(req, 64 * 1024);
    return send(res, 200, await us.setLayout(items));
  }

  const appMatch = p.match(/^\/api\/apps\/([a-z0-9-]+)$/);
  if (appMatch && req.method === 'GET') {
    const app = await us.getApp(appMatch[1]);
    if (!app) return send(res, 404, { error: '小应用不存在' });
    if (app.meta.blocked) return send(res, 403, { error: `该小应用已被下架：${app.meta.blocked.reason}` });
    await us.recordOpen(appMatch[1]);
    return send(res, 200, app);
  }
  if (appMatch && req.method === 'DELETE') {
    await shares.removeByOwner(user.uid, appMatch[1]);
    await us.deleteApp(appMatch[1]);
    broadcastTo(user.uid, 'apps', { id: appMatch[1], action: 'delete' });
    return send(res, 200, { ok: true });
  }

  // 历史版本 / 回滚
  const verMatch = p.match(/^\/api\/apps\/([a-z0-9-]+)\/(versions|restore|share)$/);
  if (verMatch) {
    const [, id, what] = verMatch;
    if (what === 'versions' && req.method === 'GET') {
      const list = await us.listVersions(id);
      return list ? send(res, 200, list) : send(res, 404, { error: '小应用不存在' });
    }
    if (what === 'restore' && req.method === 'POST') {
      const { version } = await readBody(req, 1024);
      const meta = await us.restoreVersion(id, version);
      broadcastTo(user.uid, 'apps', { id, action: 'publish' });
      return send(res, 200, meta);
    }
    // 分享：GET 查看状态，POST 分享 / 更新分享（重新审核），DELETE 取消分享
    if (what === 'share') {
      const app = await us.getApp(id);
      if (!app) return send(res, 404, { error: '小应用不存在' });
      const current = app.meta.shareId ? await shares.get(app.meta.shareId) : null;
      const view = (sh) => (sh ? { ...shares.publicInfo(sh), url: `${baseUrl(req)}/s/${sh.id}`, review: sh.review, outdated: sh.version !== app.meta.version } : null);
      if (req.method === 'GET') return send(res, 200, { share: current && current.status !== 'withdrawn' ? view(current) : null, enabled: canShare(user) });
      if (!canShare(user)) return send(res, 403, { error: '分享功能内测中，暂未开放' });
      if (req.method === 'POST') return send(res, 200, { share: view(await shares.publish(user.uid, us, id)) });
      if (req.method === 'DELETE') { await shares.withdraw(user.uid, us, id); return send(res, 200, { ok: true }); }
    }
  }

  const kvMatch = p.match(/^\/api\/kv\/([a-z0-9-]+)$/);
  if (kvMatch && req.method === 'GET') return send(res, 200, await us.kvAll(kvMatch[1]));
  if (kvMatch && req.method === 'POST') {
    const { key, value } = await readBody(req, 1024 * 1024);
    await us.kvSet(kvMatch[1], key, value === null ? undefined : value);
    return send(res, 200, { ok: true });
  }

  // 对 Agent 说：手机上提需求，推给电脑助手
  if (p === '/api/requests' && req.method === 'GET') return send(res, 200, { requests: await requests.list(user.uid), helperOnline: helperOnline(user.uid) });
  if (p === '/api/requests' && req.method === 'POST') {
    const { text, executor = 'helper' } = await readBody(req, 8192);
    if (executor === 'builtin' && !canUseAgent(user)) return send(res, 403, { error: '云端 AI 内测中，暂未开放' });
    const r = await requests.create(user.uid, text, executor);
    broadcastTo(user.uid, 'request', r);
    if (executor === 'builtin') {
      agent.enqueue({ uid: user.uid, requestId: r.id, text: r.text, store: us, limits, broadcast: (e, d) => broadcastTo(user.uid, e, d) });
    } else sendSse(helpers.get(user.uid), 'request', r);
    return send(res, 200, { request: r, helperOnline: helperOnline(user.uid) });
  }
  const cm = p.match(/^\/api\/requests\/(r_[a-f0-9]{10})\/cancel$/);
  if (cm && req.method === 'POST') {
    const r = await requests.update(user.uid, cm[1], { status: 'cancelled', text: '已取消' });
    broadcastTo(user.uid, 'request', r);
    return send(res, 200, r);
  }

  // 电脑 Claude：手机发消息 → 推给电脑助手 → 电脑上的 Claude 回复实时推回手机
  if (p === '/api/pc' && req.method === 'GET') return send(res, 200, { turns: await pcchat.list(user.uid), ...pcStatus(user.uid) });
  if (p === '/api/pc' && req.method === 'POST') {
    const t = await pcchat.create(user.uid, await readBody(req, 48 * 1024 * 1024));
    broadcastTo(user.uid, 'pc', t);
    sendPcToHelper(user.uid, 'pc', t);
    return send(res, 200, { turn: t, ...pcStatus(user.uid) });
  }
  if (p === '/api/pc/sessions' && req.method === 'POST') {
    const { reqId, data } = await readBody(req, 16 * 1024);
    if (!/^l_[a-f0-9]{10}$/.test(String(reqId)) || typeof data !== 'string') return send(res, 400, { error: '请求格式不对' });
    const r = await askPcList(user.uid, reqId, data);
    return send(res, r.error ? 503 : 200, r);
  }
  // 手机对「需要确认的操作」的回答（密文），转给正在做这一轮的电脑助手
  const pam = p.match(/^\/api\/pc\/(p_[a-f0-9]{10})\/answer$/);
  if (pam && req.method === 'POST') {
    const { data } = await readBody(req, 16 * 1024);
    const t = await pcchat.get(user.uid, pam[1]);
    if (!t) return send(res, 404, { error: '消息不存在' });
    if (t.status !== 'working') return send(res, 409, { error: '这一轮已经结束了' });
    for (const h of claudeHelpers(user.uid)) sendSse([h], 'pc-answer', { id: t.id, data: String(data || '') });
    return send(res, 200, { ok: true });
  }
  const pcm = p.match(/^\/api\/pc\/(p_[a-f0-9]{10})\/cancel$/);
  if (pcm && req.method === 'POST') {
    const t = await pcchat.cancel(user.uid, pcm[1]);
    if (!t) return send(res, 404, { error: '消息不存在' });
    broadcastTo(user.uid, 'pc', t);
    for (const h of claudeHelpers(user.uid)) sendSse([h], 'pc-cancel', { id: t.id });
    return send(res, 200, t);
  }

  // 桌面卡片
  if (p === '/api/widgets' && req.method === 'GET') return send(res, 200, await listWidgets(us));
  const widgetMatch = p.match(/^\/api\/widgets\/([a-z0-9-]+)$/);
  if (widgetMatch && req.method === 'POST') {
    const id = widgetMatch[1];
    if (!(await us.getApp(id))) return send(res, 404, { error: '小应用不存在' });
    const { widget } = await readBody(req, 16 * 1024);
    await us.kvSet(id, WIDGET_KEY, widget == null ? undefined : normalizeWidget(widget));
    broadcastTo(user.uid, 'widget', { id });
    return send(res, 200, { ok: true });
  }

  // 开通会员（支付）
  if (p.startsWith('/api/pay/')) {
    if (!canPay(user)) return send(res, 403, { error: '在线开通暂未开放' });
    if (p === '/api/pay/products' && req.method === 'GET') {
      return send(res, 200, { products: Object.entries(payments.PRODUCTS).map(([key, v]) => ({ key, name: v.name, amount: v.amount, days: v.days })), channels: payments.channels() });
    }
    if (p === '/api/pay/orders' && req.method === 'GET') return send(res, 200, await payments.listMyOrders(user.uid));
    if (p === '/api/pay/orders' && req.method === 'POST') {
      const { product, channel } = await readBody(req, 1024);
      return send(res, 200, await payments.createOrder(user.uid, product, channel));
    }
    const om = p.match(/^\/api\/pay\/orders\/(o_[a-z0-9]{8,20})(\/mock-pay)?$/);
    if (om && !om[2] && req.method === 'GET') {
      const o = await payments.getOrder(user.uid, om[1]);
      return o ? send(res, 200, o) : send(res, 404, { error: '订单不存在' });
    }
    if (om && om[2] && req.method === 'POST') {
      const r = await payments.mockPay(user.uid, om[1]);
      return send(res, 200, { order: await payments.getOrder(user.uid, om[1]), already: r.already });
    }
    return send(res, 404, { error: 'not found' });
  }

  if (p === '/api/inbox' && req.method === 'GET') return send(res, 200, await us.listMessages());
  if (p === '/api/inbox/read' && req.method === 'POST') { await us.markAllRead(); return send(res, 200, { ok: true }); }
  if (p === '/api/proxy' && req.method === 'POST') return send(res, 200, await proxyFetch(user, await readBody(req)));

  return send(res, 404, { error: 'not found' });
}

// 启动：建表 → 把重启前没做完的云端需求标记失败 → 开始监听
// 服务器刚开机时数据库可能还没起来：等它，最多两分钟；还连不上就退出，让 pm2 重新拉起（不能留着一个不监听端口的空进程）
for (let i = 0; ; i++) {
  try { await db.migrate(); break; } catch (e) {
    if (i >= 40 || !/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|PROTOCOL_CONNECTION_LOST|ER_SERVER_SHUTDOWN/.test(`${e.code} ${e.message}`)) { console.error('数据库连不上，退出重来：', e.message); process.exit(1); }
    if (i === 0) console.log('数据库还没就绪，等它启动…');
    await new Promise((r) => setTimeout(r, 3000));
  }
}
await agent.recoverAfterRestart();

const httpServer = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    // 数据库报错里有表名、语句，只写日志，不返回给客户端
    if (err.sqlState || err.sql || /^(ER_|ERR_SQLITE|ECONN|PROTOCOL_)/.test(err.code || '')) {
      console.error(`[数据库] ${req.method} ${req.url.split('?')[0]} ${err.code} ${err.message}`);
      err = Object.assign(new Error('服务器出了点问题，请稍后再试'), { status: 500 });
    }
    const status = err instanceof auth.AuthError || Number.isInteger(err.status) ? err.status : 400;
    if (!res.headersSent) send(res, status, { error: err.message });
    else res.end();
  });
});
// 连接空闲 6 分钟再关（默认 5 秒）。手机隔几秒到几十秒发一次，默认值下它常拿到一条刚被服务器关掉的旧连接，发出去就失败，
// 表现成“网络不通”；留得比手机那边的 5 分钟久，就总是手机先关，也省得每次重新建连接。
httpServer.keepAliveTimeout = 360000;
httpServer.headersTimeout = 365000;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`掌盒 PocketBox 多用户版已启动  端口 ${PORT}  数据库：${db.engine === 'sqlite' ? '内置' : 'MySQL'}  登录：${auth.linkOnly ? '二维码或配对码' : smsMode === 'aliyun' ? '手机号（阿里云短信）' : '手机号（测试模式，验证码打印在日志里）'}`);
});
