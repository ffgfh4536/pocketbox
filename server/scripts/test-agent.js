// 内置 Agent（云端 AI）测试：用假模型（PB_AGENT_MOCK=1），不消耗真实 API 额度。
// 用法：node scripts/test-agent.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from './test-db.js';

const PORT = 3796;
const BASE = `http://127.0.0.1:${PORT}`;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const codes = {};
const testDb = await createTestDb();
function startServer(dataDir, env = {}) {
  const proc = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, POCKETBOX_DATA: dataDir, PB_DB_URL: testDb.url, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve) => {
    proc.stdout.on('data', (buf) => {
      const text = buf.toString();
      for (const m of text.matchAll(/(\d{11}) 的验证码：(\d{6})/g)) codes[m[1]] = m[2];
      if (text.includes('已启动')) resolve(proc);
    });
    proc.stderr.on('data', (b) => process.stderr.write(b));
  });
}
const stop = (proc) => new Promise((r) => { proc.on('exit', r); proc.kill(); });

async function api(p, { method = 'GET', body, session } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (session) headers['x-pb-session'] = session;
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function login(phone) {
  delete codes[phone];
  await api('/api/auth/code', { method: 'POST', body: { phone } });
  for (let i = 0; i < 50 && !codes[phone]; i++) await new Promise((r) => setTimeout(r, 20)); // 验证码从服务的输出里读，可能比响应晚到一点
  const r = await api('/api/auth/login', { method: 'POST', body: { phone, code: codes[phone], agreed: true } });
  return { session: r.data.token, me: (await api('/api/me', { session: r.data.token })).data };
}
async function waitDone(session, id) {
  for (let i = 0; i < 50; i++) {
    const r = (await api('/api/requests', { session })).data.requests.find((x) => x.id === id);
    if (['done', 'failed', 'cancelled'].includes(r.status)) return r;
    await sleep(100);
  }
  return null;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-agent-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'moderation-words.txt'), 'block:违禁测试词\n');
const ADMIN = '13800000021', USER = '13900000022';

// 没配置模型时，管理员也看不到云端 AI
let server = await startServer(dataDir, { PB_ADMIN_PHONES: ADMIN });
try {
  const a = await login(ADMIN);
  check('没配置模型时不显示云端 AI', a.me.features.agent === false);
} finally { await stop(server); }

server = await startServer(dataDir, { PB_ADMIN_PHONES: ADMIN, PB_AGENT_MOCK: '1' });
try {
  const a = await login(ADMIN);
  const u = await login(USER);
  check('管理员可用云端 AI', a.me.features.agent === true);
  check('普通用户内测期间不可用', u.me.features.agent === false);
  check('普通用户提交云端需求被拒绝', (await api('/api/requests', { method: 'POST', session: u.session, body: { text: '做个计时器', executor: 'builtin' } })).status === 403);
  check('未知执行方式被拒绝', (await api('/api/requests', { method: 'POST', session: a.session, body: { text: 'x', executor: 'hack' } })).status === 400);

  const before = (await api('/api/apps', { session: a.session })).data.length;
  const r = await api('/api/requests', { method: 'POST', session: a.session, body: { text: '做个番茄钟', executor: 'builtin' } });
  check('云端需求已受理', r.status === 200 && r.data.request.executor === 'builtin');
  const done = await waitDone(a.session, r.data.request.id);
  check('云端 AI 做好并回复', done?.status === 'done' && !!done.appId, JSON.stringify(done));
  const apps = (await api('/api/apps', { session: a.session })).data;
  check('小应用已发布到自己的掌盒', apps.length === before + 1 && apps.some((x) => x.id === done.appId));
  const inbox = (await api('/api/inbox', { session: a.session })).data;
  check('收到完成通知', inbox[0]?.appId === done.appId);

  const bad = await api('/api/requests', { method: 'POST', session: a.session, body: { text: '做个违禁测试词页面', executor: 'builtin' } });
  const badDone = await waitDone(a.session, bad.data.request.id);
  check('输入命中禁用词直接拒绝', badDone?.status === 'failed' && badDone.updates.some((x) => x.text.includes('不允许')), JSON.stringify(badDone?.updates));

  const bad2 = await api('/api/requests', { method: 'POST', session: a.session, body: { text: '做个页面（违禁测试）', executor: 'builtin' } });
  const bad2Done = await waitDone(a.session, bad2.data.request.id);
  check('模型输出命中禁用词时不发布', bad2Done?.status === 'failed' && (await api('/api/apps', { session: a.session })).data.length === before + 1, JSON.stringify(bad2Done?.updates));

  const helperReq = await api('/api/requests', { method: 'POST', session: a.session, body: { text: '电脑做' } });
  check('不选云端时仍交给电脑助手', helperReq.data.request.executor === 'helper' && helperReq.data.request.status === 'queued');
} finally { await stop(server); }

// 云端需求做到一半服务重启：标记为失败，不会卡住
const uid = (await testDb.query('SELECT uid FROM users WHERE phone = ?', [ADMIN]))[0].uid;
await testDb.query("INSERT INTO requests (id, uid, text, executor, status, updates, created_at) VALUES ('r_00000000aa', ?, '中断的', 'builtin', 'working', '[]', ?)", [uid, Date.now()]);
server = await startServer(dataDir, { PB_ADMIN_PHONES: ADMIN, PB_AGENT_MOCK: '1' });
try {
  const a = await login(ADMIN);
  const r = (await api('/api/requests', { session: a.session })).data.requests.find((x) => x.id === 'r_00000000aa');
  check('重启后中断的云端需求标记为失败', r?.status === 'failed');
  const h = (await api('/api/requests', { session: a.session })).data.requests.find((x) => x.text === '电脑做');
  check('电脑助手的需求不受影响', h?.status === 'queued');
} finally {
  await stop(server);
  fs.rmSync(tmp, { recursive: true, force: true });
  await testDb.drop();
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
