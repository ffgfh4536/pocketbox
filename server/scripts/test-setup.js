// 一键安装测试：把仓库复制到一个全新的目录（路径带空格、中文和单引号），从零安装，再检查登录、发布、更新、停止。
// 用法：node scripts/test-setup.js     用临时的用户目录，不碰本机的 WorkBuddy；在 CI 里还会测开机自启
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 3789;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-setup-')));
const repo = path.join(tmp, "掌 盒's 目录");
const home = path.join(tmp, 'home');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };
const src = path.resolve(import.meta.dirname, '../..');
for (const f of execFileSync('git', ['-c', 'core.quotepath=off', 'ls-files', '-co', '--exclude-standard', 'server'], { cwd: src, encoding: 'utf8' }).trim().split('\n')) {
  if (fs.existsSync(path.join(src, f))) fs.cpSync(path.join(src, f), path.join(repo, f));
}
const wbFile = path.join(home, '.workbuddy', 'mcp.json');
fs.mkdirSync(path.dirname(wbFile), { recursive: true });
fs.writeFileSync(wbFile, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));

// 从别的目录运行，环境里不带数据库配置
const env = { ...process.env, HOME: home, USERPROFILE: home };
delete env.PB_DB_URL;
// 当作系统里没装 Node，只有 Agent 自带的那份
env.PB_NO_SYSTEM_NODE = '1';
const auto = process.env.CI ? [] : ['--no-autostart'];
function setup(...args) {
  const r = spawnSync(process.execPath, [path.join(repo, 'server/scripts/setup.js'), ...args], { cwd: tmp, env, encoding: 'utf8', timeout: 240000 });
  console.log(`${r.stdout}${r.stderr}`.trim().replace(/^/gm, '  | '));
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const api = async (p, session, body) => {
  const r = await fetch(BASE + p, { method: body ? 'POST' : 'GET', headers: { connection: 'close', 'content-type': 'application/json', 'x-pb-session': session || '' }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
};
const page = () => fs.readFileSync(path.join(repo, 'server/data/connect.html'), 'utf8');
const linkIn = (html) => /localhost:\d+\/#login\/([\w-]{43})/.exec(html)[1];
const wb = () => JSON.parse(fs.readFileSync(wbFile, 'utf8')).mcpServers;

try {
  const t0 = Date.now();
  const r = setup('--workbuddy', '--no-open', '--port', String(PORT), ...auto);
  check('一条命令装好', r.code === 0, `${Math.round((Date.now() - t0) / 1000)} 秒`);
  check('输出里没有密钥和登录令牌', !/pbk_|#login/.test(r.out));
  if (process.env.CI) check('设好了开机自启', r.out.includes('已设成开机自启') || process.platform === 'linux');
  if (process.env.CI && process.platform === 'win32') check('电脑助手也装上了', r.out.includes('电脑助手已启动') && fs.existsSync(path.join(home, 'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/PocketBox Helper.lnk')));
  check('页面有二维码', page().includes('<svg') || !r.out.includes('手机地址'));

  const token = linkIn(page());
  const login = await api('/api/auth/link', '', { token });
  check('用链接直接登录', login.status === 200 && login.data.isNew === true);
  check('链接只能用一次', (await api('/api/auth/link', '', { token })).status === 400);
  const s = login.data.token;
  const me = (await api('/api/me', s)).data;
  check('显示为本机主人', me.phone === '本机主人');
  check('有示例小应用', (await api('/api/apps', s)).data.length === 4);
  check('不提供手机号登录', (await api('/api/auth/mode')).data.mode === 'link' && (await api('/api/auth/code', '', { phone: '13800000001' })).status === 403
    && (await api('/api/auth/login', '', { phone: '13800000001', code: '123456', agreed: true })).status === 403);
  const codeIn = (html) => /class="c">(\d{4}) (\d{4})</.exec(html).slice(1).join('');
  const byCode = await api('/api/auth/link', '', { token: codeIn(page()) });
  check('用配对码能登录，只能用一次', byCode.status === 200 && !byCode.data.isNew && (await api('/api/auth/link', '', { token: codeIn(page()) })).status === 400);
  check('是管理员', me.isAdmin === true);
  check('页面里的密钥能用', page().includes(`Bearer ${me.mcpKey}`));

  // 照着写给 WorkBuddy 的配置真的启动一次转接器
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const conf = wb().pocketbox;
  check('系统没有 Node 时，在掌盒里留一份固定的', conf.command === path.join(repo, 'server/data', process.platform === 'win32' ? 'node.exe' : 'node') && fs.existsSync(conf.command), conf.command);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({ ...conf, env: { ...process.env, ...conf.env } }));
  const pub = await client.callTool({ name: 'publish_app', arguments: { id: 'setup-test', name: '测试', html: '<h1>你好</h1>' } });
  await client.close();
  check('WorkBuddy 的配置能连上并发布小应用', !pub.isError && (await api('/api/apps/setup-test', s)).status === 200);
  check('没动 WorkBuddy 原有的配置，留了备份', wb().other?.command === 'x' && fs.existsSync(`${wbFile}.pocketbox-bak`));
  check('技能已装好', fs.existsSync(path.join(home, '.workbuddy/skills/pocketbox/SKILL.md')));

  check('给家人开账号', setup('--add', '小明', '--no-open').code === 0 && !page().includes('pbk_'));
  const fam = await api('/api/auth/link', '', { token: codeIn(page()) });
  const famMe = (await api('/api/me', fam.data.token)).data;
  check('家人的账号是分开的，不是管理员', famMe.phone === '小明' && !famMe.isAdmin && (await api('/api/apps/setup-test', fam.data.token)).status === 404);
  check('不合适的名字会报错', setup('--add', 'a,b', '--no-open').code === 1);
  check('能重新生成二维码', setup('--link', '--no-open').code === 0 && linkIn(page()) !== token);
  check('再运行一次就是更新', setup('--no-open', ...auto).code === 0);
  check('更新后登录和小应用都在', (await api('/api/apps/setup-test', s)).status === 200);
  check('--status 显示运行中', setup('--status').out.includes('正在运行'));

  // 真的点一次开机启动项
  if (process.env.CI && process.platform === 'win32') {
    setup('--stop');
    const dir = path.join(home, 'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup');
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Process -FilePath $env:PB_LNK'], { env: { ...env, PB_LNK: path.join(dir, 'PocketBox.lnk') } });
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await new Promise((r) => setTimeout(r, 500)); up = await fetch(BASE, { headers: { connection: 'close' } }).then((r) => r.ok, () => false); }
    check('开机启动项能把服务拉起来', up);
    const helperLog = () => { try { return fs.readFileSync(path.join(repo, 'server/helper/helper.log'), 'utf8'); } catch { return ''; } };
    for (let i = 0; i < 80 && !helperLog().includes('已连接'); i++) await new Promise((r) => setTimeout(r, 500));
    check('电脑助手连上了服务', helperLog().includes('已连接'), helperLog().slice(-300));
  }

  fs.writeFileSync(wbFile, JSON.stringify({ mcpServers: { pocketbox: { command: 'node', args: ['别处'] } } }));
  setup('--workbuddy', '--no-open', ...auto);
  check('WorkBuddy 已接别的掌盒时不覆盖', wb().pocketbox.args[0] === '别处');
  fs.writeFileSync(wbFile, '{坏的');
  setup('--workbuddy', '--no-open', ...auto);
  check('配置文件坏了时不改动', fs.readFileSync(wbFile, 'utf8') === '{坏的');
  check('不认识的选项会报错', setup('--abc').code !== 0);
} catch (e) {
  check('测试没有中断', false, e.stack);
} finally {
  const r = process.env.CI ? setup('--uninstall') : setup('--stop');
  let up = true;
  try { await fetch(BASE); } catch { up = false; }
  check('能停下来，数据还在', r.code === 0 && !up && fs.existsSync(path.join(repo, 'server/data/pocketbox.db')));
  if (failed) { try { console.log(fs.readFileSync(path.join(repo, 'server/data/server.log'), 'utf8').slice(-3000)); } catch { /* 没有日志 */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.log(`临时目录没删干净：${e.message}`); }
}
console.log(failed ? `\n${failed} 项没通过` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
