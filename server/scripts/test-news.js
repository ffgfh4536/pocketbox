// 「每日新闻」示例测试：能发布和推送；境外来源、伪装成国内的网址、缺链接的一律拒绝，而且不会推进去一半。
// 用法：node scripts/test-news.js
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from './test-db.js';

const PORT = 3792;
const BASE = `http://127.0.0.1:${PORT}`;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };

const testDb = await createTestDb();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-news-'));
let code = '';
const server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, PB_DB_URL: testDb.url, POCKETBOX_DATA: path.join(tmp, 'data') }, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  await new Promise((resolve, reject) => {
    server.on('exit', () => reject(new Error('服务没有启动')));
    server.stdout.on('data', (b) => { code = /验证码：(\d{6})/.exec(b)?.[1] || code; if (String(b).includes('已启动')) resolve(); });
  });
  const api = async (p, session, body) => (await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-pb-session': session || '' }, body: body && JSON.stringify(body) })).json();
  const phone = '13900000031';
  await api('/api/auth/code', '', { phone });
  for (let i = 0; i < 20 && !code; i++) await new Promise((r) => setTimeout(r, 100));
  const { token } = await api('/api/auth/login', '', { phone, code, agreed: true });
  const { mcpKey } = await api('/api/me', token);
  const push = (mode, data) => {
    const args = ['examples/daily-news/push.mjs', mode];
    if (data) { const f = path.join(tmp, 'in.json'); fs.writeFileSync(f, JSON.stringify(data)); args.push(f); }
    const r = spawnSync(process.execPath, args, { env: { ...process.env, PB_URL: BASE, PB_KEY: mcpKey }, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };
  const item = (o) => ({ title: '测试新闻', summary: '摘要', detail: '正文', source: '中国新闻网', url: 'https://www.chinanews.com.cn/gn/1.shtml', ...o });
  const kv = () => api('/api/kv/daily-news', token);

  check('发布小应用', push('publish').ok);
  const good = push('brief', { date: '2026-01-01', headline: '头条', items: [item({ topic: '测试事件' }), item({ title: '第二条', url: 'https://www.gov.cn/a.htm' })] });
  check('国内来源的早报能推送', good.ok, good.out.trim());
  const data = await kv();
  check('手机上收到两条', data['e:brief-2026-01-01']?.items.length === 2);
  check('有通知', (await api('/api/inbox', token)).some((m) => m.title.includes('早报')));
  check('能列出推过的', push('recent').out.includes('测试事件'));

  for (const [name, o] of [
    ['境外来源', { url: 'https://www.example.com/news' }],
    ['域名里夹带国内网站', { url: 'https://chinanews.com.cn.evil.com/a' }],
    ['域名结尾相似', { url: 'https://evilnews.cn/a' }],
    ['用户名伪装', { url: 'https://www.gov.cn@evil.com/a' }],
    ['境外配图', { image: 'https://www.example.com/a.jpg' }],
    ['没有原文链接', { url: '' }],
    ['javascript 链接', { url: 'javascript:alert(1)//.gov.cn' }],
  ]) check(`拒绝：${name}`, !push('flash', { items: [item(), item(o)] }).ok);
  check('被拒绝的一条都没进去', JSON.stringify(await kv()) === JSON.stringify(data));
} catch (e) {
  check('测试没有中断', false, e.message);
} finally {
  server.removeAllListeners('exit'); await new Promise((r) => { server.on('exit', r); server.kill(); });
  await testDb.drop();
}
console.log(failed ? `\n${failed} 项没通过` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
