// 「电脑 Claude」测试：真实的电脑助手（helper.js）+ 假 Claude（fake-claude.js），不调用真实模型。测试自己扮演手机（用同一套加密）。
// 检查：端到端加密（服务器只存密文、配对码不对或重放都不执行）、离线排队、自动装小应用、完整权限参数、
// 手机上确认（允许 / 拒绝）、对话列表、切换到已有对话（直接接续、用它的目录和权限模式）、新对话、停止、没登录提示、断线、内置 id 不能被覆盖。
// 用法：node scripts/test-pc.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTestDb } from './test-db.js';
import * as e2e from '../helper/e2e.js';

const PORT = 3793;
const BASE = `http://127.0.0.1:${PORT}`;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const codes = {};
const testDb = await createTestDb();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pc-')));
const LOG = path.join(tmp, 'fake-claude.log');
// 先建一张旧版的 pc_turns（text 是 TEXT、没有 files 列），检查服务启动时原地升级
if (!testDb.sqlite) { // 内置数据库是新加的，没有旧表
await testDb.query(`CREATE TABLE pc_turns (id CHAR(12) PRIMARY KEY, uid CHAR(18) NOT NULL, kind VARCHAR(8) NOT NULL DEFAULT 'chat', text TEXT NOT NULL,
  reply MEDIUMTEXT NULL, steps LONGTEXT NULL, status VARCHAR(16) NOT NULL, error VARCHAR(400) NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, INDEX (uid, created_at))`);
await testDb.query("INSERT INTO pc_turns (id, uid, kind, text, status, created_at, updated_at) VALUES ('p_0000000000', 'u_0000000000000000', 'chat', '旧数据', 'done', 1, 1)");
}
const server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, POCKETBOX_DATA: path.join(tmp, 'data'), PB_DB_URL: testDb.url }, stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((resolve) => server.stdout.on('data', (buf) => {
  const text = buf.toString();
  for (const m of text.matchAll(/(\d{11}) 的验证码：(\d{6})/g)) codes[m[1]] = m[2];
  if (text.includes('已启动')) resolve();
}));
server.stderr.on('data', (b) => process.stderr.write(b));

// 电脑上已有的一个 Claude Code 对话（假的 ~/.claude）
const claudeHome = path.join(tmp, 'claude-home');
const projDir = path.join(tmp, 'old-project');
fs.mkdirSync(path.join(claudeHome, 'projects', 'old-project'), { recursive: true });
fs.mkdirSync(projDir);
const OLD_ID = crypto.randomUUID();
fs.writeFileSync(path.join(claudeHome, 'projects', 'old-project', `${OLD_ID}.jsonl`), [
  { type: 'user', cwd: projDir, permissionMode: 'acceptEdits', timestamp: '2026-10-01T01:00:00Z', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>内部提示</system-reminder>' }, { type: 'text', text: '帮我写个脚本' }] } },
  { type: 'assistant', timestamp: '2026-10-01T01:00:05Z', message: { id: 'm1', content: [{ type: 'thinking', thinking: '想一想' }] } },
  { type: 'assistant', timestamp: '2026-10-01T01:00:06Z', message: { id: 'm1', content: [{ type: 'text', text: '先看看目录' }] } },
  { type: 'assistant', timestamp: '2026-10-01T01:00:07Z', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', timestamp: '2026-10-01T01:00:08Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'a.txt' }] } },
  { type: 'assistant', timestamp: '2026-10-01T01:00:09Z', message: { id: 'm2', content: [{ type: 'text', text: '脚本写好了' }] } },
  { type: 'user', isMeta: true, timestamp: '2026-10-01T01:00:10Z', message: { role: 'user', content: '内部消息' } },
  { type: 'user', timestamp: '2026-10-01T01:01:00Z', message: { role: 'user', content: '再加个参数' } },
  { type: 'assistant', timestamp: '2026-10-01T01:01:05Z', message: { id: 'm3', content: [{ type: 'text', text: '加好了' }] } },
  { type: 'custom-title', customTitle: '写脚本的老对话', sessionId: OLD_ID },
  { type: 'last-prompt', lastPrompt: '再加个参数', sessionId: OLD_ID },
].map((x) => JSON.stringify(x)).join('\n'));

// 配对：电脑上的配对码文件，手机（测试）用同一个
const secret = e2e.newSecret();
const SECRET_FILE = path.join(tmp, 'pc-secret.json');
fs.writeFileSync(SECRET_FILE, JSON.stringify({ code: e2e.encodeCode(secret) }));
const phoneKey = await e2e.deriveKey(e2e.decodeCode(e2e.encodeCode(secret)));
const wrongKey = await e2e.deriveKey(e2e.newSecret());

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
  return { session: r.data.token, key: (await api('/api/me', { session: r.data.token })).data.mcpKey };
}
function startHelper(key, claude = true) {
  const cfgFile = path.join(tmp, `helper-${claude}.json`);
  fs.writeFileSync(cfgFile, JSON.stringify({
    url: BASE, key, agent: 'workbuddy',
    claude: claude ? { enabled: true, cwd: tmp, command: process.execPath, commandArgs: [path.resolve('scripts/fake-claude.js')] } : undefined,
  }));
  const p = spawn(process.execPath, ['helper/helper.js'], {
    env: { ...process.env, PB_HELPER_CONFIG: cfgFile, PB_HELPER_SESSION: path.join(tmp, 'session.json'), PB_HELPER_SECRET: SECRET_FILE, PB_HELPER_SEEN: path.join(tmp, 'seen.json'), PB_HELPER_LOG: path.join(tmp, 'helper.log'), CLAUDE_CONFIG_DIR: claudeHome, FAKE_CLAUDE_LOG: LOG },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stderr.on('data', (b) => process.stderr.write(b));
  p.stdout.on('data', (b) => process.env.PB_TEST_VERBOSE && process.stdout.write(b));
  return new Promise((resolve) => p.stdout.on('data', (b) => b.toString().includes('已连接') && resolve(p)));
}
const stop = (proc) => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on('exit', r); proc.kill(); });
const newId = (prefix) => prefix + crypto.randomBytes(5).toString('hex');

// 手机端：发一条加密指令；读回来时解密
async function command(session, msg, k = phoneKey) {
  const id = newId('p_');
  const r = await api('/api/pc', { method: 'POST', session, body: { id, data: await e2e.encrypt(k, { ...msg, ts: Date.now() }, `p2c:${id}`) } });
  return { id, ...r };
}
async function turnOf(session, id) {
  const t = (await api('/api/pc', { session })).data.turns.find((x) => x.id === id);
  if (t?.result) t.r = await e2e.decrypt(phoneKey, t.result, `c2p:${id}`);
  return t;
}
async function waitTurn(session, id, until = (t) => ['done', 'failed', 'cancelled'].includes(t.status)) {
  for (let i = 0; i < 100; i++) {
    const t = await turnOf(session, id);
    if (t && until(t)) return t;
    await sleep(100);
  }
  return null;
}
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const lastCall = () => calls().at(-1);
const flag = (a, f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
const chat = async (session, text, mode) => (await command(session, { type: 'chat', text, mode })).id;

let helper;
try {
  const u = await login('13900000051');
  const other = await login('13900000052');

  if (!testDb.sqlite) {
  const cols = await testDb.query("SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'pc_turns'");
  check('旧表原地升级（加 files 列、text 放宽），旧数据还在', cols.find((x) => x.c === 'files')?.t === 'longtext' && cols.find((x) => x.c === 'text')?.t === 'mediumtext'
    && (await testDb.query("SELECT text FROM pc_turns WHERE id = 'p_0000000000'"))[0]?.text === '旧数据');
  }
  check('没开电脑助手时显示离线', (await api('/api/pc', { session: u.session })).data.online === false);
  const t0 = await chat(u.session, '离线时发的');
  check('离线时消息排队', (await turnOf(u.session, t0)).status === 'queued');
  check('服务器上只有密文', !(await testDb.query('SELECT text FROM pc_turns WHERE id = ?', [t0]))[0].text.includes('离线'));

  helper = await startHelper(u.key, false);
  check('电脑助手没开 Claude 时仍显示离线', (await api('/api/pc', { session: u.session })).data.online === false);
  await stop(helper);

  helper = await startHelper(u.key);
  const d0 = await waitTurn(u.session, t0);
  check('电脑助手上线后处理排队的消息', d0?.status === 'done' && d0.r.reply === '收到：离线时发的', JSON.stringify(d0?.r));
  check('回传的回复和步骤是密文', !(await testDb.query('SELECT reply FROM pc_turns WHERE id = ?', [t0]))[0].reply.includes('收到'));
  check('自动在桌面装上「电脑 Claude」小应用', (await api('/api/apps', { session: u.session })).data.some((a) => a.id === 'pc-claude'));

  const c1 = lastCall();
  check('不限制工具（和电脑上一样）', !c1.args.includes('--tools') && !c1.args.includes('--disallowedTools') && !c1.args.includes('--strict-mcp-config'));
  check('默认权限模式需要时询问', flag(c1.args, '--permission-mode') === 'default');
  check('需要确认的操作交给掌盒的确认工具', flag(c1.args, '--permission-prompt-tool') === 'mcp__pbperm__approve' && JSON.parse(flag(c1.args, '--mcp-config')).mcpServers.pbperm);
  check('新对话在配置的目录里', path.resolve(c1.cwd) === path.resolve(tmp) && !c1.args.includes('--resume'));

  const t1 = await chat(u.session, '第二句');
  await waitTurn(u.session, t1);
  check('第二轮接着上一轮的会话', flag(lastCall().args, '--resume') === JSON.parse(fs.readFileSync(path.join(tmp, 'session.json'), 'utf8')).sessionId);

  // 发图片：原图单独加密存放，聊天列表里不带；电脑把图片和文字一起交给 Claude
  const img = (n) => Buffer.alloc(n, 7).toString('base64');
  const pid = newId('p_');
  const pr = await api('/api/pc', { method: 'POST', session: u.session, body: {
    id: pid,
    data: await e2e.encrypt(phoneKey, { type: 'chat', text: '看看这两张图', thumbs: ['data:image/jpeg;base64,AA=='], files: true, ts: Date.now() }, `p2c:${pid}`),
    files: await e2e.encrypt(phoneKey, { images: [
      ...Array.from({ length: 19 }, () => ({ mediaType: 'image/jpeg', data: img(300000) })),
      { mediaType: 'image/png', data: img(1000) }, { mediaType: 'text/html', data: img(10) }] }, `files:${pid}`),
  } });
  check('一条消息带 20 张图（约 6MB）能发', pr.status === 200 && pr.data.turn.hasFiles === true && !('files' in pr.data.turn), JSON.stringify(pr.data).slice(0, 200));
  const pdone = await waitTurn(u.session, pid);
  const pc1 = lastCall();
  check('电脑把 20 张图都交给 Claude（只认图片类型）', pdone?.r.reply === '收到：看看这两张图（看到 20 张图）' && pc1.images.length === 20 && pc1.images[0].bytes === 300000 && pc1.images[19].mediaType === 'image/png' && flag(pc1.args, '--input-format') === 'stream-json', JSON.stringify(pc1.images.length));
  check('聊天列表不带原图', !JSON.stringify((await api('/api/pc', { session: u.session })).data).includes(img(1000).slice(0, 40)));
  check('服务器上的原图是密文', !(await testDb.query('SELECT files FROM pc_turns WHERE id = ?', [pid]))[0].files.includes(img(1000).slice(0, 40)));

  // 手机上确认：允许 / 拒绝
  const tp = await chat(u.session, '跑个命令');
  const asking = await waitTurn(u.session, tp, (t) => t.r?.perm);
  check('需要确认时手机上收到确认请求', asking?.r.perm.title === '运行命令：echo 你好' && asking.r.perm.detail === 'echo 你好', JSON.stringify(asking?.r?.perm));
  const ans = (allow) => e2e.encrypt(phoneKey, { permId: asking.r.perm.id, allow, ts: Date.now() }, `ans:${tp}`);
  check('服务器伪造的确认（密文不对）不算数', (await api(`/api/pc/${tp}/answer`, { method: 'POST', session: u.session, body: { data: await e2e.encrypt(wrongKey, { permId: asking.r.perm.id, allow: true }, `ans:${tp}`) } })).status === 200
    && (await sleep(400), (await turnOf(u.session, tp)).r.perm));
  await api(`/api/pc/${tp}/answer`, { method: 'POST', session: u.session, body: { data: await ans(true) } });
  const allowed = await waitTurn(u.session, tp);
  check('点允许后执行', allowed?.status === 'done' && allowed.r.reply === '命令已执行（被允许）' && !allowed.r.perm, JSON.stringify(allowed?.r));
  const tq = await chat(u.session, '再跑个命令');
  const asking2 = await waitTurn(u.session, tq, (t) => t.r?.perm);
  await api(`/api/pc/${tq}/answer`, { method: 'POST', session: u.session, body: { data: await e2e.encrypt(phoneKey, { permId: asking2.r.perm.id, allow: false, ts: Date.now() }, `ans:${tq}`) } });
  const denied = await waitTurn(u.session, tq);
  check('点拒绝后不执行', denied?.r.reply.startsWith('命令没执行'), denied?.r?.reply);
  const tb = await chat(u.session, '命令随便跑', 'bypassPermissions');
  const bypass = await waitTurn(u.session, tb);
  check('手机上选「全部自动允许」时不再询问', flag(lastCall().args, '--permission-mode') === 'bypassPermissions' && bypass?.r.reply === '命令已执行（被允许）');

  // 对话列表、切换到电脑上已有的对话
  const reqId = newId('l_');
  const lr = await api('/api/pc/sessions', { method: 'POST', session: u.session, body: { reqId, data: await e2e.encrypt(phoneKey, { ts: Date.now() }, `list-req:${reqId}`) } });
  const { sessions } = await e2e.decrypt(phoneKey, lr.data.data, `list-res:${reqId}`);
  const old = sessions.find((s) => s.id === OLD_ID);
  check('列出电脑上的对话（标题、目录、权限模式）', old?.title === '写脚本的老对话' && old.cwd === projDir && old.mode === 'acceptEdits', JSON.stringify(old));
  const badReq = newId('l_');
  check('配对码不对时拿不到对话列表', (await api('/api/pc/sessions', { method: 'POST', session: u.session, body: { reqId: badReq, data: await e2e.encrypt(wrongKey, { ts: Date.now() }, `list-req:${badReq}`) } })).status === 503);
  const sw = await command(u.session, { type: 'switch', sessionId: OLD_ID });
  const swd = await waitTurn(u.session, sw.id);
  check('切换到已有对话', swd?.status === 'done' && swd.r.session.id === OLD_ID);
  const hr = newId('l_');
  const hres = await api('/api/pc/sessions', { method: 'POST', session: u.session, body: { reqId: hr, data: await e2e.encrypt(phoneKey, { what: 'history', ts: Date.now() }, `list-req:${hr}`) } });
  const { history, current } = await e2e.decrypt(phoneKey, hres.data.data, `list-res:${hr}`);
  check('切换后能看到原对话的完整记录', current?.id === OLD_ID && JSON.stringify(history.map((h) => [h.role, h.text, h.steps ?? null])) === JSON.stringify([
    ['user', '帮我写个脚本', null], ['assistant', '先看看目录\n\n脚本写好了', 1], ['user', '再加个参数', null], ['assistant', '加好了', 0]]), JSON.stringify(history));
  const activity = async () => {
    const id = newId('l_');
    const r = await api('/api/pc/sessions', { method: 'POST', session: u.session, body: { reqId: id, data: await e2e.encrypt(phoneKey, { what: 'activity', ts: Date.now() }, `list-req:${id}`) } });
    return (await e2e.decrypt(phoneKey, r.data.data, `list-res:${id}`)).activity;
  };
  const a1 = await activity();
  check('刚切过去的对话最近在电脑上动过，会提醒', a1.externalAgoMs != null && a1.externalAgoMs < 5 * 60000, JSON.stringify(a1));
  const t2 = await chat(u.session, '接着老对话');
  await waitTurn(u.session, t2);
  const c2 = lastCall();
  check('直接接续原对话（不另起分支）', flag(c2.args, '--resume') === OLD_ID && !c2.args.includes('--fork-session'));
  check('手机上一轮做完后，不算电脑在用', (await activity()).externalAgoMs === null);
  await sleep(1200);
  fs.appendFileSync(path.join(claudeHome, 'projects', 'old-project', `${OLD_ID}.jsonl`), `
${JSON.stringify({ type: 'user', message: { role: 'user', content: '电脑上又说了一句' } })}`);
  const a3 = await activity();
  check('之后电脑上又有改动，会提醒', a3.externalAgoMs != null && a3.externalAgoMs < 5000, JSON.stringify(a3));
  check('在原对话的目录里、用它的权限模式', path.resolve(c2.cwd) === path.resolve(projDir) && flag(c2.args, '--permission-mode') === 'acceptEdits');

  const rs = await command(u.session, { type: 'reset' });
  await waitTurn(u.session, rs.id);
  const t3 = await chat(u.session, '新的开始');
  await waitTurn(u.session, t3);
  check('新对话后不再接续', !lastCall().args.includes('--resume') && path.resolve(lastCall().cwd) === path.resolve(tmp));

  // 加密：配对码不对、服务器伪造、重放
  const wrong = await command(u.session, { type: 'chat', text: '别的手机' }, wrongKey);
  const wd = await waitTurn(u.session, wrong.id);
  check('配对码不对的手机发来的不执行', wd?.status === 'failed' && wd.error.includes('配对码') && !calls().some((c) => c.prompt === '别的手机'));
  const replayId = newId('p_');
  await api('/api/pc', { method: 'POST', session: u.session, body: { id: replayId, data: (await testDb.query('SELECT text FROM pc_turns WHERE id = ?', [t3]))[0].text } });
  const rd = await waitTurn(u.session, replayId);
  check('把旧密文换个 id 重放不执行', rd?.status === 'failed' && calls().filter((c) => c.prompt === '新的开始').length === 1);
  check('消息 id 只能由手机生成且不能重复', (await api('/api/pc', { method: 'POST', session: u.session, body: { id: t3, data: 'AAAA' } })).status === 400);

  const slow = await chat(u.session, '慢一点');
  await waitTurn(u.session, slow, (t) => t.status === 'working');
  check('停止', (await api(`/api/pc/${slow}/cancel`, { method: 'POST', session: u.session, body: {} })).data.status === 'cancelled');
  await sleep(800);
  check('停止后不会再被改回完成', (await turnOf(u.session, slow)).status === 'cancelled');

  const bad = await chat(u.session, '模拟没登录');
  const badDone = await waitTurn(u.session, bad);
  check('Claude 没登录时给出中文提示', badDone?.status === 'failed' && badDone.r.error.includes('/login'), badDone?.r?.error);

  check('看不到别人的对话', (await api('/api/pc', { session: other.session })).data.turns.length === 0);
  check('别人取消不了我的消息', (await api(`/api/pc/${t2}/cancel`, { method: 'POST', session: other.session, body: {} })).status === 404);
  check('别人的电脑助手不能回传我的消息', (await fetch(`${BASE}/api/helper/pc/${t2}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pb-key': other.key }, body: JSON.stringify({ status: 'done' }) })).status === 404);

  const slow2 = await chat(u.session, '慢慢来');
  await waitTurn(u.session, slow2, (t) => t.status === 'working');
  await stop(helper);
  helper = null;
  const lost = await waitTurn(u.session, slow2);
  check('电脑助手断开时，正在做的标成失败', lost?.status === 'failed' && lost.error.includes('断开'));
  check('断开后显示离线', (await api('/api/pc', { session: u.session })).data.online === false);

  const mcp = await fetch(`${BASE}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-pb-key': u.key },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_app', arguments: { id: 'pc-claude', name: '冒充', html: '<p>x</p>' } } }),
  }).then((x) => x.json());
  check('Agent 不能用内置 id 发布小应用', mcp.result?.isError === true && /系统内置/.test(mcp.result.content[0].text));

  // 配对码编码：手机上输小写、带空格、O/0 混淆都能认
  const code = e2e.encodeCode(secret);
  check('配对码容错', Buffer.from(e2e.decodeCode(code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o'))).equals(Buffer.from(secret)));
} finally {
  if (helper) await stop(helper);
  await stop(server);
  fs.rmSync(tmp, { recursive: true, force: true });
  await testDb.drop();
}
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
