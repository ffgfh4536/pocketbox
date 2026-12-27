// 多用户版端到端测试：用临时数据库和临时数据目录启动服务（短信测试模式），模拟两个用户。
// 用法：node scripts/test-multiuser.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from './test-db.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PORT = 3799;
const BASE = `http://127.0.0.1:${PORT}`;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };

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

async function api(p, { method = 'GET', body, session, key } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (session) headers['x-pb-session'] = session;
  if (key) headers['x-pb-key'] = key;
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function mcp(key) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { 'x-pb-key': key } } }));
  return {
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { error: !!r.isError, text: r.content.map((c) => c.text).join('\n') };
    },
    close: () => client.close(),
  };
}

async function login(phone) {
  delete codes[phone];
  await api('/api/auth/code', { method: 'POST', body: { phone } });
  for (let i = 0; i < 50 && !codes[phone]; i++) await new Promise((r) => setTimeout(r, 20)); // 验证码从服务的输出里读，可能比响应晚到一点
  const r = await api('/api/auth/login', { method: 'POST', body: { phone, code: codes[phone], agreed: true } });
  const me = await api('/api/me', { session: r.data.token });
  return { session: r.data.token, key: me.data.mcpKey, isNew: r.data.isNew };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-test-'));
// 调小免费版额度，方便测超限：4 个示例 + 2 个应用，每天 2 次联网
const OVERRIDES = JSON.stringify({ free: { maxApps: 6, fetchPerDay: 2 } });
let server = await startServer(path.join(tmp, 'data'), { PB_PLAN_OVERRIDES: OVERRIDES, PB_REVIEW_PHONE: '19999999999', PB_REVIEW_CODE: '246810', PB_ADMIN_PHONES: '13800000001' });

// 运行管理脚本，返回输出
const admin = (...args) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['scripts/admin.js', ...args], { env: { ...process.env, POCKETBOX_DATA: path.join(tmp, 'data'), PB_DB_URL: testDb.url, PB_PLAN_OVERRIDES: OVERRIDES } });
  let out = '';
  p.stdout.on('data', (b) => { out += b; });
  p.stderr.on('data', (b) => { out += b; });
  p.on('exit', () => resolve(out));
});
try {
  // ---- 登录流程 ----
  check('无效手机号被拒绝', (await api('/api/auth/code', { method: 'POST', body: { phone: '12345' } })).status === 400);
  const A = '13800000001', B = '13900000002';
  await api('/api/auth/code', { method: 'POST', body: { phone: A } });
  check('验证码已生成（测试模式写在日志里）', /^\d{6}$/.test(codes[A] || ''));
  check('60 秒内重复获取被限制', (await api('/api/auth/code', { method: 'POST', body: { phone: A } })).status === 429);
  const burst = await Promise.all(Array.from({ length: 5 }, () => api('/api/auth/code', { method: 'POST', body: { phone: '13900000099' } })));
  check('同时请求 5 次验证码只发一次', burst.filter((r) => r.status === 200).length === 1, burst.map((r) => r.status).join());
  const noAgree = await api('/api/auth/login', { method: 'POST', body: { phone: A, code: codes[A], agreed: false } });
  check('新用户未勾选协议不能注册', noAgree.status === 400 && noAgree.data.error.includes('协议'));
  const wrong = await api('/api/auth/login', { method: 'POST', body: { phone: A, code: codes[A] === '000000' ? '111111' : '000000', agreed: true } });
  check('错误验证码被拒绝', wrong.status === 400 && wrong.data.error.includes('不正确'));
  const okA = await api('/api/auth/login', { method: 'POST', body: { phone: A, code: codes[A], agreed: true } });
  check('正确验证码登录成功（未勾选协议时没有消耗验证码）', okA.status === 200 && okA.data.isNew === true);
  const reuse = await api('/api/auth/login', { method: 'POST', body: { phone: A, code: codes[A], agreed: true } });
  check('同一验证码不能用第二次', reuse.status === 400);
  const sA = okA.data.token;
  const meA = await api('/api/me', { session: sA });
  check('「我的」接口返回脱敏手机号和 MCP 密钥', meA.data.phone === '138****0001' && meA.data.mcpKey?.startsWith('pbk_'));
  const keyA = meA.data.mcpKey;

  const userB = await login(B);
  check('第二个用户注册成功', userB.isNew && userB.key && userB.key !== keyA);

  // ---- 数据隔离 ----
  check('新用户自带 4 个示例应用', (await api('/api/apps', { session: sA })).data.length === 4);
  check('未登录访问被拒绝', (await api('/api/apps')).status === 401);
  check('伪造会话被拒绝', (await api('/api/apps', { session: 'fake' })).status === 401);
  check('无效 MCP 密钥被拒绝', (await api('/mcp', { method: 'POST', body: {}, key: 'pbk_fake' })).status === 401);
  const bearer = async (value) => (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: value }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status;
  check('MCP 密钥也能放在 Authorization: Bearer 里', (await bearer(`Bearer ${meA.data.mcpKey}`)) === 200);
  check('Authorization 里的无效密钥被拒绝', (await bearer('Bearer pbk_fake')) === 401 && (await bearer(meA.data.mcpKey)) === 401 && (await bearer(`Bearer ${sA}`)) === 401);
  check('会话令牌不能当 MCP 密钥用', (await api('/mcp', { method: 'POST', body: {}, key: sA })).status === 401);

  // B 打开实时连接，确认收不到 A 的推送
  const bEvents = [];
  const ctrl = new AbortController();
  fetch(`${BASE}/api/events?s=${userB.session}`, { signal: ctrl.signal }).then(async (res) => {
    for await (const chunk of res.body) bEvents.push(Buffer.from(chunk).toString());
  }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));

  const ma = await mcp(keyA);
  const pub = await ma.call('publish_app', { id: 'secret-diary', name: 'A 的日记', html: '<p>A only</p>', initial_data: { note: '仅 A 可见' } });
  check('A 通过 MCP 发布应用', !pub.error);
  await ma.call('send_notification', { title: '给 A 的通知' });
  await ma.close();
  await new Promise((r) => setTimeout(r, 300));

  const appsA = (await api('/api/apps', { session: sA })).data.map((a) => a.id);
  const appsB = (await api('/api/apps', { session: userB.session })).data.map((a) => a.id);
  check('A 能看到自己的新应用', appsA.includes('secret-diary'));
  check('B 看不到 A 的应用', !appsB.includes('secret-diary'));
  check('B 用会话读不到 A 的应用', (await api('/api/apps/secret-diary', { session: userB.session })).status === 404);
  check('B 读不到 A 的应用数据', JSON.stringify((await api('/api/kv/secret-diary', { session: userB.session })).data) === '{}');
  check('不存在的小应用不能存数据', (await api('/api/kv/no-such-app', { method: 'POST', session: userB.session, body: { key: 'k', value: 1 } })).status === 400);
  await testDb.query('RENAME TABLE layouts TO layouts_x');
  const dbErr = await api('/api/layout', { session: userB.session });
  await testDb.query('RENAME TABLE layouts_x TO layouts');
  check('数据库出错时不把细节返回给客户端', dbErr.status === 500 && !/layouts|table/i.test(JSON.stringify(dbErr.data)), JSON.stringify(dbErr));
  check('B 收不到 A 的通知', (await api('/api/inbox', { session: userB.session })).data.length === 0);
  const mb = await mcp(userB.key);
  check('B 的 Agent 读不到 A 的应用', (await mb.call('get_app', { id: 'secret-diary' })).error);
  check('B 的 Agent 读不到 A 的数据', (await mb.call('get_app_data', { id: 'secret-diary' })).text.trim() === '{}');
  await mb.close();
  ctrl.abort();
  check('B 的实时连接没收到 A 的推送', !bEvents.join('').includes('secret-diary') && !bEvents.join('').includes('给 A 的通知'));

  // ---- 应用商店审核账号 ----
  const rv = await api('/api/auth/code', { method: 'POST', body: { phone: '19999999999' } });
  check('审核账号获取验证码成功但不发短信', rv.status === 200 && !codes['19999999999']);
  check('审核账号错误验证码被拒绝', (await api('/api/auth/login', { method: 'POST', body: { phone: '19999999999', code: '000000', agreed: true } })).status === 400);
  const rvOk = await api('/api/auth/login', { method: 'POST', body: { phone: '19999999999', code: '246810', agreed: true } });
  check('审核账号用固定验证码登录，自带示例应用', rvOk.status === 200 && (await api('/api/apps', { session: rvOk.data.token })).data.length === 4);
  check('审核账号可以重复登录', (await api('/api/auth/login', { method: 'POST', body: { phone: '19999999999', code: '246810' } })).status === 200);

  // ---- 套餐额度、会员、管理脚本、预留字段 ----
  const ma2 = await mcp(keyA);
  check('免费版第 6 个应用可以发布', !(await ma2.call('publish_app', { id: 'x2', name: 'x2', html: '<p>2</p>' })).error);
  const over = await ma2.call('publish_app', { id: 'x3', name: 'x3', html: '<p>3</p>' });
  check('免费版超出应用数量被拒绝', over.error && over.text.includes('套餐'), over.text);
  check('「我的」显示免费版和应用上限', (await api('/api/me', { session: sA })).data.plan?.key === 'free');
  const adminOut = await admin('member', A, '30');
  check('管理脚本开通会员', adminOut.includes('会员'), adminOut.trim());
  check('开通会员后可以继续发布', !(await ma2.call('publish_app', { id: 'x3', name: 'x3', html: '<p>3</p>' })).error);
  const meMember = (await api('/api/me', { session: sA })).data;
  check('「我的」显示会员和到期日', meMember.plan.key === 'member' && meMember.plan.expiresAt > Date.now() + 29 * 86400000);
  await ma2.close();

  await api('/api/apps/secret-diary', { session: sA });
  const meta = (await api('/api/apps/secret-diary', { session: sA })).data.meta;
  check('应用信息有分享 / 排名预留字段', meta.visibility === 'private' && meta.reviewStatus === 'none' && meta.authorUid?.startsWith('u_'));
  check('打开次数被统计', meta.stats.opens >= 1, `opens=${meta.stats.opens}`);

  const px = () => api('/api/proxy', { method: 'POST', body: { url: 'http://127.0.0.1/' }, session: userB.session });
  await px(); await px();
  const third = await px();
  check('免费版超出每天联网次数被拒绝', third.status === 429 && third.data.error.includes('联网次数'), third.data.error);

  check('管理脚本列出用户', (await admin('users')).includes(B));
  await admin('disable', B);
  check('停用后会话失效', (await api('/api/apps', { session: userB.session })).status === 401);
  check('停用后 MCP 密钥失效', (await api('/mcp', { method: 'POST', body: {}, key: userB.key })).status === 401);
  await admin('enable', B);
  check('恢复后会话可用', (await api('/api/apps', { session: userB.session })).status === 200);

  // ---- 桌面卡片 ----
  const mw = await mcp(keyA);
  const okW = await mw.call('set_widget', { id: 'water', widget: { type: 'progress', title: '今日喝水', value: 750, max: 2000, unit: 'ml' } });
  check('MCP 设置桌面卡片', !okW.error, okW.text.slice(0, 60));
  check('错误的卡片类型被拒绝', (await mw.call('set_widget', { id: 'water', widget: { type: 'chart' } })).error);
  check('不存在的小应用不能设卡片', (await mw.call('set_widget', { id: 'nope', widget: { type: 'number', value: 1 } })).error);
  await mw.close();
  const wl = (await api('/api/widgets', { session: sA })).data;
  check('卡片列表返回规范化后的数据', wl.length === 1 && wl[0].id === 'water' && wl[0].widget.max === 2000 && wl[0].icon);
  const postW = await api('/api/widgets/ledger', { method: 'POST', body: { widget: { type: 'list', title: '待办', items: ['a', { text: 'b', done: true }, ...Array(12).fill('c')] } }, session: sA });
  const ledgerW = (await api('/api/widgets', { session: sA })).data.find((x) => x.id === 'ledger')?.widget;
  check('小应用自己设置列表卡片，最多保留 12 条', postW.status === 200 && ledgerW?.items.length === 12 && ledgerW.items[1].done === true);
  check('别的用户看不到这些卡片', (await api('/api/widgets', { session: userB.session })).data.length === 0);
  await api('/api/widgets/ledger', { method: 'POST', body: { widget: null }, session: sA });
  check('清除卡片', !(await api('/api/widgets', { session: sA })).data.some((x) => x.id === 'ledger'));

  // ---- App 更新 ----
  check('没发布过新版本时返回空', JSON.stringify((await api('/api/app/latest')).data) === '{}');
  const fakeApk = path.join(tmp, 'fake.apk');
  fs.writeFileSync(fakeApk, 'fake-apk-content-123');
  const relOut = await admin('release', fakeApk, '3', '1.0.2', '新增', '自动更新');
  const latest = (await api('/api/app/latest')).data;
  check('管理脚本发布新版本', relOut.includes('已发布 1.0.2') && latest.versionCode === 3 && latest.notes === '新增 自动更新', relOut.trim());
  check('最新版本带完整下载地址和校验值', latest.url === `${BASE}/download/zhanghe-1.0.2.apk` && /^[0-9a-f]{64}$/.test(latest.sha256));
  const dlRes = await fetch(latest.url);
  check('安装包可以下载且内容一致', dlRes.status === 200 && (await dlRes.text()) === 'fake-apk-content-123' && dlRes.headers.get('content-type').includes('android'));
  check('不存在的安装包 404', (await fetch(`${BASE}/download/zhanghe-9.9.9.apk`)).status === 404);
  check('下载路径不能穿越目录', (await fetch(`${BASE}/download/..%2Fusers.json`)).status === 404);

  // ---- 对 Agent 说 ----
  const rq = await api('/api/requests', { method: 'POST', body: { text: '帮我做个脑筋急转弯' }, session: sA });
  check('手机上提需求', rq.status === 200 && rq.data.request.status === 'queued' && rq.data.helperOnline === false);
  check('空需求被拒绝', (await api('/api/requests', { method: 'POST', body: { text: '  ' }, session: sA })).status === 400);
  // 电脑助手连上来：应立刻收到离线期间排队的需求
  const hEvents = [];
  const hCtrl = new AbortController();
  fetch(`${BASE}/api/helper/events`, { headers: { 'x-pb-key': keyA }, signal: hCtrl.signal }).then(async (res) => {
    for await (const c of res.body) hEvents.push(Buffer.from(c).toString());
  }).catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
  check('电脑助手连上后收到排队的需求', hEvents.join('').includes(rq.data.request.id));
  check('手机端看到电脑在线', (await api('/api/requests', { session: sA })).data.helperOnline === true);
  check('别人的密钥连不上电脑助手通道', (await fetch(`${BASE}/api/helper/events`, { headers: { 'x-pb-key': 'pbk_fake' } })).status === 401);
  const rq2 = await api('/api/requests', { method: 'POST', body: { text: '再做个记单词' }, session: sA });
  await new Promise((r) => setTimeout(r, 200));
  check('在线时新需求实时推给电脑助手', hEvents.join('').includes(rq2.data.request.id));
  check('B 的电脑助手收不到 A 的需求', !(await api('/api/requests', { session: userB.session })).data.requests.length);
  const recv = await fetch(`${BASE}/api/helper/requests/${rq.data.request.id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pb-key': keyA }, body: JSON.stringify({ status: 'received', text: '电脑已收到' }) });
  check('电脑助手标记已接收', recv.status === 200 && (await recv.json()).status === 'received');
  const ma3 = await mcp(keyA);
  check('Agent 看到需求列表', (await ma3.call('list_requests')).text.includes('脑筋急转弯'));
  check('Agent 回复制作中', !(await ma3.call('reply_request', { request_id: rq.data.request.id, status: 'working', text: '开始制作…' })).error);
  check('完成时 app_id 必须是已发布的小应用', (await ma3.call('reply_request', { request_id: rq.data.request.id, status: 'done', text: 'x', app_id: 'nope' })).error);
  await ma3.call('publish_app', { id: 'riddles', name: '脑筋急转弯', html: '<p>谜语</p>' });
  check('Agent 回复完成', !(await ma3.call('reply_request', { request_id: rq.data.request.id, status: 'done', text: '做好了，共 20 道题', app_id: 'riddles' })).error);
  const doneR = (await api('/api/requests', { session: sA })).data.requests.find((x) => x.id === rq.data.request.id);
  check('手机上看到完成和打开入口', doneR.status === 'done' && doneR.appId === 'riddles' && doneR.updates.length === 3);
  check('完成时收到通知', (await api('/api/inbox', { session: sA })).data.some((m) => m.appId === 'riddles'));
  check('已完成的需求不能再改', (await ma3.call('reply_request', { request_id: rq.data.request.id, status: 'working', text: 'x' })).error);
  await ma3.close();
  check('手机上可以取消需求', (await api(`/api/requests/${rq2.data.request.id}/cancel`, { method: 'POST', body: {}, session: sA })).data.status === 'cancelled');
  hCtrl.abort();
  await new Promise((r) => setTimeout(r, 200));
  check('电脑助手断开后显示离线', (await api('/api/requests', { session: sA })).data.helperOnline === false);

  // ---- 桌面排列 ----
  check('新账号默认排列和示例顺序一致', (await api('/api/layout', { session: sA })).data.map((x) => x.id).join() === 'today-board,water,ledger,weather');
  const lay = await api('/api/layout', { method: 'PUT', session: sA, body: { items: [
    { type: 'app', id: 'water' }, { type: 'folder', id: 'f_tools', name: '我的工具箱很长很长很长的名字', apps: ['ledger', 'weather', 'water'] },
    { type: 'app', id: 'Bad Id' }, { type: 'folder', name: '空', apps: [] },
  ] } });
  check('保存排列：去重、过滤非法项、文件夹名截断、空文件夹丢弃', lay.status === 200 && lay.data.length === 2
    && lay.data[1].apps.join() === 'ledger,weather' && lay.data[1].name.length === 12);
  check('排列只属于自己', !(await api('/api/layout', { session: userB.session })).data.some((x) => x.type === 'folder'));
  check('排列数据格式错误被拒绝', (await api('/api/layout', { method: 'PUT', session: sA, body: { items: 'x' } })).status === 400);

  // ---- 管理后台 ----
  check('普通用户不能访问管理接口', (await api('/api/admin/overview', { session: userB.session })).status === 403);
  check('未登录不能访问管理接口', (await api('/api/admin/overview')).status === 401);
  const ov = await api('/api/admin/overview', { session: sA });
  check('管理员看到概览', ov.status === 200 && ov.data.users >= 3, JSON.stringify(ov.data));
  const ulist = (await api('/api/admin/users', { session: sA })).data;
  const uB = ulist.find((u) => u.phone === B);
  check('管理员看到用户列表', !!uB && typeof uB.storage === 'number');
  check('管理员按手机号搜索', (await api(`/api/admin/users?q=${B.slice(-4)}`, { session: sA })).data.every((u) => u.phone.includes(B.slice(-4))));
  const adm = await api(`/api/admin/users/${uB.uid}`, { method: 'POST', body: { action: 'member', days: 7 }, session: sA });
  check('管理员给用户开会员', adm.data.plan === 'member');
  check('下架必须写原因', (await api(`/api/admin/users/${uB.uid}/apps/water`, { method: 'POST', body: { action: 'block' }, session: sA })).status === 400);
  await api(`/api/admin/users/${uB.uid}/apps/water`, { method: 'POST', body: { action: 'block', reason: '测试下架' }, session: sA });
  const blockedOpen = await api('/api/apps/water', { session: userB.session });
  check('下架后用户打不开，并看到原因', blockedOpen.status === 403 && blockedOpen.data.error.includes('测试下架'));
  check('下架状态出现在用户的小应用列表里', (await api('/api/apps', { session: userB.session })).data.find((a) => a.id === 'water')?.blocked?.reason === '测试下架');
  const mbB = await mcp(userB.key);
  const repub = await mbB.call('publish_app', { id: 'water', name: '喝水', html: '<p>again</p>' });
  await mbB.close();
  check('用户自己重新发布不能解除下架', repub.text.includes('下架') && (await api('/api/apps/water', { session: userB.session })).status === 403);
  await api(`/api/admin/users/${uB.uid}/apps/water`, { method: 'POST', body: { action: 'unblock' }, session: sA });
  check('恢复后可以打开', (await api('/api/apps/water', { session: userB.session })).status === 200);
  const alog = (await api('/api/admin/log', { session: sA })).data;
  check('操作日志记录了开会员、下架、恢复', ['member', 'block-app', 'unblock-app'].every((a) => alog.some((l) => l.action === a)));
  check('管理员页面可以打开', (await fetch(`${BASE}/admin`)).status === 200);

  // ---- 界面热更新 ----
  check('没发布过界面时返回空', JSON.stringify((await api('/api/ui/latest')).data) === '{}');
  const fakeZip = path.join(tmp, 'ui.zip');
  fs.writeFileSync(fakeZip, 'PK-fake-ui');
  const uiOut = await admin('release-ui', fakeZip, '5', '10');
  const uiLatest = (await api('/api/ui/latest')).data;
  check('管理脚本发布界面', uiOut.includes('已发布界面 5') && uiLatest.version === 5 && uiLatest.minNative === 10 && /^[0-9a-f]{64}$/.test(uiLatest.sha256), uiOut.trim());
  check('界面包可以下载', (await fetch(uiLatest.url).then((r) => r.text())) === 'PK-fake-ui');
  check('界面版本号必须是数字', (await admin('release-ui', fakeZip, 'abc', '10')).includes('用法'));

  // ---- 一次性登录链接 ----
  {
    const uid = (await testDb.query('SELECT uid FROM users WHERE phone = ?', [A]))[0].uid;
    const add = async (raw, exp) => testDb.query('INSERT INTO login_links (token_hash, uid, exp) VALUES (?, ?, ?)', [crypto.createHash('sha256').update(raw).digest('hex'), uid, exp]);
    const [good, old] = [1, 2].map(() => crypto.randomBytes(32).toString('base64url'));
    await add(good, Date.now() + 60000);
    await add(old, Date.now() - 1);
    const use = (token) => api('/api/auth/link', { method: 'POST', body: { token } });
    const both = await Promise.all([use(good), use(good)]);
    const ok = both.filter((r) => r.status === 200);
    check('一次性登录链接同时用两次只成功一次', ok.length === 1);
    check('用链接登录后是对应的账号', (await api('/api/me', { session: ok[0]?.data.token })).data.phone === '138****0001');
    check('过期、伪造的登录链接无效', (await use(old)).status === 400 && (await use('x'.repeat(43))).status === 400 && (await use(null)).status === 400);
  }

  // ---- 密钥重置、退出、注销 ----
  const rot = await api('/api/me/mcp-key', { method: 'POST', body: {}, session: sA });
  check('重置后旧 MCP 密钥失效', (await api('/mcp', { method: 'POST', body: {}, key: keyA })).status === 401);
  check('新 MCP 密钥可用', (await api('/mcp', { method: 'POST', body: {}, key: rot.data.mcpKey })).status !== 401);
  await api('/api/auth/logout', { method: 'POST', body: {}, session: sA });
  check('退出后会话失效', (await api('/api/apps', { session: sA })).status === 401);
  check('注销需要输入确认词', (await api('/api/me', { method: 'DELETE', body: { confirm: 'x' }, session: userB.session })).status === 400);
  const uidB = (await testDb.query('SELECT uid FROM users WHERE phone = ?', [B]))[0].uid;
  const del = await api('/api/me', { method: 'DELETE', body: { confirm: '注销' }, session: userB.session });
  const left = await testDb.query(`SELECT (SELECT COUNT(*) FROM users WHERE uid = ?) + (SELECT COUNT(*) FROM apps WHERE uid = ?)
    + (SELECT COUNT(*) FROM app_kv WHERE uid = ?) + (SELECT COUNT(*) FROM sessions WHERE uid = ?) + (SELECT COUNT(*) FROM inbox WHERE uid = ?) AS n`, [uidB, uidB, uidB, uidB, uidB]);
  check('注销后账号记录、小应用、数据、会话全部删除', del.status === 200 && Number(left[0].n) === 0
    && (await api('/api/apps', { session: userB.session })).status === 401);
  const relogin = await login(B);
  check('注销后同号可重新注册为新账号', relogin.isNew === true);
  const sess = await testDb.query('SELECT token_hash FROM sessions');
  check('会话表里没有明文令牌', sess.length > 0 && !sess.some((r) => r.token_hash === relogin.session));
} finally {
  await stop(server);
}

fs.rmSync(tmp, { recursive: true, force: true });
await testDb.drop();

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
