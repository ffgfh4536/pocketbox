// 支付流程测试（模拟支付通道）：下单 → 付款 → 开通 / 续期会员，金额校验、幂等、权限。
// 用法：node scripts/test-pay.js
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from './test-db.js';

const PORT = 3795;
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
  return r.data.token;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pay-'));
const ADMIN = '13800000031', USER = '13900000032';
const server = await startServer(path.join(tmp, 'data'), { PB_ADMIN_PHONES: ADMIN, PB_PAY_MOCK: '1' });
try {
  const a = await login(ADMIN);
  const u = await login(USER);
  check('管理员看到开通入口', (await api('/api/me', { session: a })).data.features.pay === true);
  check('普通用户内测期间看不到', (await api('/api/me', { session: u })).data.features.pay === false);
  check('普通用户不能下单', (await api('/api/pay/orders', { method: 'POST', session: u, body: { product: 'member_month', channel: 'mock' } })).status === 403);

  const prod = await api('/api/pay/products', { session: a });
  check('商品和支付方式列表', prod.data.products.length === 2 && prod.data.channels[0]?.key === 'mock');
  check('不存在的商品被拒绝', (await api('/api/pay/orders', { method: 'POST', session: a, body: { product: 'x', channel: 'mock' } })).status === 400);
  check('未开通的支付通道被拒绝', (await api('/api/pay/orders', { method: 'POST', session: a, body: { product: 'member_month', channel: 'wechat' } })).status === 400);

  const o = await api('/api/pay/orders', { method: 'POST', session: a, body: { product: 'member_month', channel: 'mock' } });
  check('下单成功', o.status === 200 && o.data.order.status === 'created' && o.data.order.amount === 1500);
  check('付款前仍是免费版', (await api('/api/me', { session: a })).data.plan.key === 'free');
  const paid = await api(`/api/pay/orders/${o.data.order.id}/mock-pay`, { method: 'POST', session: a, body: {} });
  check('付款成功', paid.data.order.status === 'paid' && paid.data.already === false);
  const me1 = (await api('/api/me', { session: a })).data.plan;
  check('付款后开通会员约 31 天', me1.key === 'member' && Math.round((me1.expiresAt - Date.now()) / 86400000) === 31);
  const again = await api(`/api/pay/orders/${o.data.order.id}/mock-pay`, { method: 'POST', session: a, body: {} });
  check('重复回调不重复加天数', again.data.already === true && (await api('/api/me', { session: a })).data.plan.expiresAt === me1.expiresAt);

  const y = await api('/api/pay/orders', { method: 'POST', session: a, body: { product: 'member_year', channel: 'mock' } });
  await api(`/api/pay/orders/${y.data.order.id}/mock-pay`, { method: 'POST', session: a, body: {} });
  const me2 = (await api('/api/me', { session: a })).data.plan;
  check('续费在原到期日上顺延', Math.round((me2.expiresAt - me1.expiresAt) / 86400000) === 366);

  check('看不到别人的订单', (await api(`/api/pay/orders/${o.data.order.id}`, { session: u })).status === 403);
  check('订单列表', (await api('/api/pay/orders', { session: a })).data.length === 2);
  check('支付回调接口未接入前拒绝', (await api('/api/pay/notify/wechat', { method: 'POST', body: {} })).status === 501);
  const ov = (await api('/api/admin/overview', { session: a })).data;
  check('后台收入不计模拟订单', ov.revenue === 0 && ov.mockPaid === 2, JSON.stringify(ov));
  check('后台订单列表', (await api('/api/admin/orders', { session: a })).data.length === 2);
} finally {
  await stop(server);
  fs.rmSync(tmp, { recursive: true, force: true });
  await testDb.drop();
}
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
