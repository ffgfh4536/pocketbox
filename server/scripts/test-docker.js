// Docker 启动测试：在仓库根目录 docker compose up 之后运行，检查登录、发布小应用、重建容器后数据还在、数据库不对外开放。
// 用法（在 server 目录）：node scripts/test-docker.js        会执行 docker compose down 再 up（不删数据卷），不要对着正式环境跑
import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BASE = 'http://localhost:3700';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const compose = (...args) => execFileSync('docker', ['compose', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
async function ready() {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE)).ok) return true; } catch { /* 还没起来 */ } await sleep(1000); }
  return false;
}
const api = async (p, session, body) => {
  const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-pb-session': session || '' }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};

check('服务能打开', await ready());
const phone = '13900000061';
await api('/api/auth/code', '', { phone });
let code;
for (let i = 0; i < 20 && !code; i++) { await sleep(500); code = new RegExp(`${phone} 的验证码：(\\d{6})`).exec(compose('logs', '--no-color', 'pocketbox'))?.[1]; }
check('日志里能看到验证码', !!code);
const { token } = (await api('/api/auth/login', '', { phone, code, agreed: true })).data;
check('能登录', !!token);
const me = (await api('/api/me', token)).data;
check('新用户有示例小应用', (await api('/api/apps', token)).data.length === 4);

const call = (name, args) => {
  const r = spawnSync(process.execPath, ['scripts/call.js', name, JSON.stringify(args)], { env: { ...process.env, PB_URL: BASE, PB_KEY: me.mcpKey }, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : `失败 ${r.stderr}`;
};
check('Agent 能读到开发指南', call('get_app_guide', {}).includes('window.pb'));
check('Agent 能发布小应用', call('publish_app', { id: 'docker-test', name: '测试', html: '<h1>中文 🧪</h1>' }).includes('已发布'));
call('set_app_data', { id: 'docker-test', key: 'k', value: '值' });

const dbOpen = await new Promise((resolve) => {
  const s = net.connect(3306, '127.0.0.1');
  s.on('connect', () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
check('数据库没有对外开放端口', !dbOpen);
check('服务不是用 root 运行', compose('exec', '-T', 'pocketbox', 'id', '-u').trim() !== '0');

compose('down');
compose('up', '-d');
check('重建容器后能打开', await ready());
const app = await api('/api/apps/docker-test', token);
check('登录状态和小应用还在', app.status === 200 && app.data.html.includes('中文 🧪'));
check('小应用的数据还在', (await api('/api/kv/docker-test', token)).data.k === '值');

console.log(failed ? `\n${failed} 项没通过` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
