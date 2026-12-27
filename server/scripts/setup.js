// 一键安装：装依赖 → 后台启动并设成开机自启 → 建好账号 → 打开一个带二维码的页面，手机扫码就能用。
// 用法（任何目录都行，重复运行就是更新）：node server/scripts/setup.js [选项]
//   --workbuddy      顺便把 WorkBuddy 接好（MCP 配置、技能；Windows 上还有电脑助手）
//   --link           只重新生成登录二维码和配对码
//   --add <名字>     给家里其他人开一个账号（数据互相看不到），生成他的二维码；已有的就重新生成
//   --status         看运行状态
//   --stop           停止服务
//   --uninstall      停止服务并取消开机自启（不删数据）
//   --port <端口>    指定端口，默认 3700
//   --no-autostart   不设开机自启
//   --no-open        不自动打开二维码页面
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(`--${f}`);
const opt = (f) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };
const say = (t) => console.log(t);
class Stop extends Error {}
const die = (t) => { throw new Stop(t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 放在最前面：版本太旧时下面的代码跑不起来
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`✗ 需要 Node.js 22.13 以上，现在是 ${process.versions.node}。请先升级：https://nodejs.org/zh-cn/download`);
  process.exit(1);
}

const SERVER = path.resolve(import.meta.dirname, '..');
const REPO = path.dirname(SERVER);
const ENV_FILE = path.join(REPO, 'pocketbox.env');
const WIN = process.platform === 'win32';
process.chdir(SERVER);

// ---------- 配置 ----------
const envText = () => (fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '');
const envGet = (k) => new RegExp(`^\\s*${k}\\s*=\\s*(.*?)\\s*$`, 'm').exec(envText())?.[1] || '';
function envSet(k, v) {
  const text = envText();
  const re = new RegExp(`^\\s*${k}\\s*=.*$`, 'm');
  fs.writeFileSync(ENV_FILE, re.test(text) ? text.replace(re, () => `${k}=${v}`) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${k}=${v}\n`, { mode: 0o600 });
}
const DATA = path.resolve(process.env.POCKETBOX_DATA || envGet('POCKETBOX_DATA') || 'data');
const RUN = path.join(DATA, 'run.json');
const PAGE = path.join(DATA, 'connect.html');
fs.mkdirSync(DATA, { recursive: true });

// ---------- 启动、停止 ----------
const running = () => { try { return Date.now() - fs.statSync(RUN).mtimeMs < 10000; } catch { return false; } };
async function stopService() {
  if (!running()) return;
  fs.writeFileSync(path.join(DATA, 'run.stop'), '');
  for (let i = 0; i < 60 && running(); i++) await sleep(250);
  if (running()) die('旧的掌盒服务停不下来，重启电脑后再试');
}
const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)));
  s.listen(port, '0.0.0.0');
});
async function healthy(port) {
  try { return (await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })).text()).includes('掌盒'); } catch { return false; }
}
const ps = (script, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const RUN_JS = path.join(SERVER, 'scripts', 'run.js');
// 快捷方式在非中文的 Windows 上存不了中文，所以路径里字母数字以外的字符都写成 \u638c 这样，运行时再还原
const psPath = (t) => `([regex]::Unescape('${t.replace(/[^A-Za-z0-9 ._:-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}'))`;
// 开机自启要用一个不会消失的 node：Agent 自带的、版本管理工具装的，升级后旧路径可能就没了
let nodePath = '';
function stableNode() {
  if (nodePath) return nodePath;
  const fixed = WIN ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe')] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  const version = (file) => { try { return execFileSync(file, ['-p', 'process.versions.node'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, windowsHide: true }).trim(); } catch { return ''; } };
  const usable = (file) => { const [a, b] = fs.existsSync(file) ? version(file).split('.').map(Number) : []; return a > 22 || (a === 22 && b >= 13); };
  nodePath = (!process.env.PB_NO_SYSTEM_NODE && fixed.find(usable)) || ''; // 这个开关只给测试用
  if (nodePath) return nodePath;
  // 系统里没有合适的，就在数据目录里留一份
  const own = path.join(DATA, WIN ? 'node.exe' : 'node');
  if (!usable(own)) {
    try { fs.copyFileSync(process.execPath, own); fs.chmodSync(own, 0o755); } catch { /* 下面会检查 */ }
  }
  nodePath = usable(own) ? own : process.execPath;
  return nodePath;
}
const winArgs = () => `-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command "& ${psPath(stableNode())} ${psPath(RUN_JS)}"`;
function startService() {
  if (WIN) {
    // 交给系统的 WMI 去启动，这样 Agent 关掉自己的终端时不会把服务一起带走
    ps('$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe " + $env:PB_ARGS; ProcessStartupInformation = $s }; if ($r.ReturnValue -ne 0) { throw "启动失败 $($r.ReturnValue)" }', { PB_ARGS: winArgs() });
  } else {
    spawn(stableNode(), [RUN_JS], { detached: true, stdio: 'ignore' }).unref();
  }
}

// ---------- 开机自启（都不需要管理员权限） ----------
const MAC_PLIST = path.join(os.homedir(), 'Library/LaunchAgents/com.pocketbox.server.plist');
const UNIT = path.join(os.homedir(), '.config/systemd/user/pocketbox.service');
const xml = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function autostart(on) {
  if (WIN) {
    // 快捷方式用英文名：非中文的 Windows 存不了中文名的
    const lnk = "$lnk = Join-Path ([Environment]::GetFolderPath('Startup', 'Create')) 'PocketBox.lnk'; ";
    ps(on
      ? `${lnk}$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk); $s.TargetPath = (Get-Command powershell.exe).Source; $s.Arguments = $env:PB_ARGS; $s.WindowStyle = 7; $s.Save(); if ((New-Object -ComObject WScript.Shell).CreateShortcut($lnk).Arguments -ne $env:PB_ARGS) { Remove-Item $lnk; throw 'shortcut mismatch' }`
      : `${lnk}if (Test-Path $lnk) { Remove-Item $lnk }`, { PB_ARGS: on ? winArgs() : '' });
  } else if (process.platform === 'darwin') {
    if (!on) return fs.rmSync(MAC_PLIST, { force: true });
    fs.mkdirSync(path.dirname(MAC_PLIST), { recursive: true });
    fs.writeFileSync(MAC_PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.pocketbox.server</string>
<key>ProgramArguments</key><array><string>${xml(stableNode())}</string><string>${xml(RUN_JS)}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
`);
  } else if (on) {
    fs.mkdirSync(path.dirname(UNIT), { recursive: true });
    const uq = (t) => `"${t.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
    fs.writeFileSync(UNIT, `[Unit]\nDescription=PocketBox\n\n[Service]\nExecStart=${uq(stableNode())} ${uq(RUN_JS)}\n\n[Install]\nWantedBy=default.target\n`);
    execFileSync('systemctl', ['--user', 'enable', 'pocketbox.service'], { stdio: 'ignore' });
  } else if (fs.existsSync(UNIT)) {
    try { execFileSync('systemctl', ['--user', 'disable', 'pocketbox.service'], { stdio: 'ignore' }); } catch { /* 没启用过 */ }
    fs.rmSync(UNIT, { force: true });
  }
}

// ---------- 依赖 ----------
const [NPM, MIRROR] = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'];
// 官方源和国内镜像各下载同一个小文件，用先下完的。装的内容一样：npm 会按 package-lock.json 里的校验值核对
async function fasterRegistry() {
  const get = async (base) => { await (await fetch(`${base}/undici/-/undici-7.30.5.tgz`, { signal: AbortSignal.timeout(10000) }).then((r) => (r.ok ? r : Promise.reject(new Error(String(r.status)))))).arrayBuffer(); return base; };
  return Promise.any([get(NPM), get(MIRROR)]).catch(() => NPM);
}
async function installDeps() {
  const hash = crypto.createHash('sha256').update(fs.readFileSync('package-lock.json')).digest('hex');
  const mark = path.join('node_modules', '.pb-lock');
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === hash) return;
  // 优先用这个 Node 自带的 npm，系统里没有 npm 命令也能装
  const dir = path.dirname(process.execPath);
  const cli = [path.join(dir, 'node_modules/npm/bin/npm-cli.js'), path.join(dir, '../lib/node_modules/npm/bin/npm-cli.js')].find((f) => fs.existsSync(f));
  const runNpm = (args, stdio) => (cli ? execFileSync(process.execPath, [cli, ...args], { stdio, encoding: 'utf8' }) : execFileSync('npm', args, { stdio, encoding: 'utf8', shell: WIN }));
  const npm = (...extra) => {
    const args = ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', '--no-update-notifier', ...extra];
    return runNpm(args, ['ignore', 'ignore', 'inherit']);
  };
  say('正在下载依赖，一般一两分钟…');
  // 用户自己设过下载源的，就用他设的
  let own = NPM;
  try { own = runNpm(['config', 'get', 'registry'], ['ignore', 'pipe', 'ignore']).trim().replace(/\/$/, ''); } catch { /* 当作没设过 */ }
  const first = own === NPM ? await fasterRegistry() : own;
  try { npm(`--registry=${first}`, '--fetch-retries=1', '--fetch-timeout=20000'); } catch {
    say('下载源不通，换一个再试一次…');
    try { npm(`--registry=${first === MIRROR ? NPM : MIRROR}`); } catch { die('依赖下载失败，请检查网络后重新运行'); }
  }
  fs.writeFileSync(mark, hash);
}

// ---------- 手机能访问的地址 ----------
async function lanIp() {
  // 问系统“上网会走哪块网卡”，不会真的发出数据
  const byRoute = await new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { s.close(); resolve(''); });
    s.connect(53, '223.5.5.5', () => { const { address } = s.address(); s.close(); resolve(address); });
  });
  const list = Object.entries(os.networkInterfaces()).flatMap(([name, addrs]) => addrs.filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, ip: a.address })))
    .filter((a) => /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.ip));
  const real = list.filter((a) => !/vEthernet|VMware|VirtualBox|docker|br-|virbr|tun|tap|utun|wsl|tailscale|zerotier|clash|meta/i.test(a.name));
  return (real.find((a) => a.ip === byRoute) || real[0] || list.find((a) => a.ip === byRoute) || list[0])?.ip || '';
}

// ---------- 接 WorkBuddy ----------
const HELPER_PS1 = path.join(SERVER, 'helper', 'install.ps1');
// 开机自启里已有的电脑助手指向哪里（没有就是空）。中文名是早期版本用的
const helperLink = () => ps("[Console]::OutputEncoding = [Text.Encoding]::UTF8; foreach ($n in 'PocketBox Helper.lnk', '掌盒电脑助手.lnk') { $l = Join-Path ([Environment]::GetFolderPath('Startup', 'DoNotVerify')) $n; if (Test-Path $l) { (New-Object -ComObject WScript.Shell).CreateShortcut($l).Arguments } }").trim().replace(/\\u([0-9a-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
function setupWorkBuddy(port, key) {
  const home = path.join(os.homedir(), '.workbuddy');
  if (!fs.existsSync(home)) return say('! 没找到 WorkBuddy（~/.workbuddy 不存在），请先装好并打开一次，再运行本命令');
  const file = path.join(home, 'mcp.json');
  let conf = {};
  if (fs.existsSync(file)) {
    try { conf = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') || '{}'); } catch { return say(`! ${file} 不是正确的 JSON，没有改动它，请手动检查`); }
  }
  const bridge = path.join(SERVER, 'scripts', 'stdio-bridge.js');
  const cur = conf.mcpServers?.pocketbox;
  if (cur && !cur.args?.includes(bridge)) return say('! WorkBuddy 里已经接了另一个掌盒，没有改动它。要换成这一个，请先在 WorkBuddy 里删掉 pocketbox 再运行本命令');
  const next = { command: stableNode(), args: [bridge], env: { PB_URL: `http://localhost:${port}`, PB_KEY: key } };
  if (JSON.stringify(cur) !== JSON.stringify(next)) {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.pocketbox-bak`);
    fs.writeFileSync(file, JSON.stringify({ ...conf, mcpServers: { ...conf.mcpServers, pocketbox: next } }, null, 2), { mode: 0o600 });
  }
  fs.cpSync(path.join(SERVER, 'skill', 'pocketbox'), path.join(home, 'skills', 'pocketbox'), { recursive: true });
  say('✓ WorkBuddy 已接好。请在 WorkBuddy 的「连接器」里找到 pocketbox 点「信任」，看不到就重启 WorkBuddy');
  if (!WIN || has('no-autostart')) return;
  try { setupHelper(port, key); } catch (e) { say(`! 电脑助手没装上，不影响其他功能：${String(e.message).split('\n')[0]}`); }
}
// 电脑助手：在手机上提需求，自动唤起这台电脑上的 WorkBuddy
function setupHelper(port, key) {
  const cfg = path.join(SERVER, 'helper', 'config.json');
  const old = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, 'utf8').replace(/^\uFEFF/, '')) : null;
  const other = helperLink();
  if (other && !other.includes(path.join(SERVER, 'helper'))) return say('! 这台电脑已经装过另一个掌盒的电脑助手，没有改动它');
  fs.writeFileSync(cfg, JSON.stringify({ agent: 'workbuddy', ...old, url: `http://localhost:${port}`, key, node: stableNode() }, null, 2), { mode: 0o600 });
  if (!other) execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PS1], { stdio: 'ignore', windowsHide: true });
  say('✓ 电脑助手已启动：在手机上点「对 Agent 说」，这台电脑上的 WorkBuddy 会自动开工');
}

// ---------- 二维码页面 ----------
async function connectPage(port, user, auth, name) {
  const { default: qrcode } = await import('qrcode-generator');
  const pub = envGet('PB_PUBLIC_URL').replace(/\/$/, '');
  const ip = await lanIp();
  const phoneBase = pub && !/localhost|127\.0\.0\.1/.test(pub) ? pub : ip ? `http://${ip}:${port}` : '';
  const phoneUrl = phoneBase && `${phoneBase}/#login/${await auth.createLoginLink(user.uid)}`;
  const pcUrl = `http://localhost:${port}/#login/${await auth.createLoginLink(user.uid)}`;
  const code = (await auth.createLoginLink(user.uid, { short: true })).replace(/(\d{4})/, '$1 ');
  let svg = '';
  if (phoneUrl) { const qr = qrcode(0, 'M'); qr.addData(phoneUrl); qr.make(); svg = qr.createSvgTag({ cellSize: 6, margin: 12, scalable: true }); }
  const field = (label, v) => `<div class="f"><span>${label}</span><code>${xml(v)}</code><button data-v="${xml(v)}">复制</button></div>`;
  fs.writeFileSync(PAGE, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>连接掌盒</title><style>.c{font-size:26px;font-weight:600;letter-spacing:2px}
body{font:16px/1.6 system-ui,"Microsoft YaHei",sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#222;background:#f6f6f4}
section{background:#fff;border-radius:14px;padding:20px;margin:16px 0}h1{font-size:24px}h2{font-size:18px;margin:0 0 8px}.qr{width:260px;margin:12px auto}.qr svg{width:100%;height:auto;display:block}
p{margin:6px 0}.m{color:#666;font-size:14px}.f{display:flex;gap:8px;align-items:center;margin:8px 0}.f span{width:112px;flex:none;color:#666;font-size:14px}.f code{flex:1;min-width:0;overflow-wrap:anywhere;background:#f3f3f1;padding:6px 8px;border-radius:8px;font-size:13px}
button,a.b{border:0;border-radius:8px;background:#222;color:#fff;padding:8px 14px;font:inherit;font-size:14px;cursor:pointer;text-decoration:none;display:inline-block}</style></head><body>
<h1>${name ? `给「${xml(name)}」用的掌盒` : '掌盒装好了'}</h1>
<section><h2>1. 手机扫码打开</h2>${svg ? `<div class="qr">${svg}</div><p>手机和电脑连同一个 Wi-Fi，用<b>相机或浏览器</b>扫码，扫完就登录好了。</p>` : '<p>没找到局域网地址。请让电脑连上 Wi-Fi，再重新生成。</p>'}
<p>不方便扫码，或者把掌盒添加到主屏幕后要求登录，就输入配对码：<br><span class="c">${code}</span></p>
<p class="m">二维码和配对码 15 分钟内有效，各能用一次，不要发给别人。打不开时，看看电脑有没有弹出防火墙提示，选「允许」。</p>
<p><a class="b" href="${xml(pcUrl)}" target="_blank" rel="noreferrer">在这台电脑上打开</a></p></section>
${name ? '' : `<section><h2>2. 接上豆包工作</h2><p class="m">用 WorkBuddy 且安装时已自动接好的，跳过这一步。</p>
<p>豆包电脑版 →「工作」模式 →「技能 · 连接器」→ 新建自定义连接器，照着填：</p>
${field('服务器名称', '掌盒')}${field('传输类型', 'HTTP')}${field('服务器 URL', `http://localhost:${port}/mcp`)}${field('Headers 名称', 'Authorization')}${field('Headers 值', `Bearer ${user.mcpKey}`)}
<p class="m">Headers 的值等于你的账号密码，不要截图或发给别人。</p></section>
`}<section><h2>3. 说一句试试</h2><p>「用掌盒给我做一个喝水提醒」</p></section>
<script>for(const b of document.querySelectorAll('button[data-v]'))b.onclick=async()=>{const t=document.createElement('textarea');t.value=b.dataset.v;document.body.append(t);t.select();document.execCommand('copy');t.remove();b.textContent='已复制';setTimeout(()=>b.textContent='复制',1500)}</script></body></html>`, { mode: 0o600 });
  return { phoneBase };
}
function openPage() {
  if (has('no-open')) return;
  try {
    // 用打开网页的默认浏览器，不走 .html 的文件关联：关联乱了的电脑会弹「你要如何打开这个文件」
    if (WIN) ps("$exe = ''; try { $id = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice').ProgId; $cmd = (Get-ItemProperty -LiteralPath \"Registry::HKEY_CLASSES_ROOT\\$id\\shell\\open\\command\").'(default)'; if ($cmd -match '^\"([^\"]+\\.exe)\"') { $exe = $Matches[1] } } catch {}; if ($exe -and (Test-Path -LiteralPath $exe)) { Start-Process -FilePath $exe -ArgumentList $env:PB_URI } else { Start-Process -FilePath $env:PB_PAGE }", { PB_PAGE: PAGE, PB_URI: pathToFileURL(PAGE).href });
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [PAGE], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch { /* 打不开就让用户自己点 */ }
}

// ---------- 主流程 ----------
async function main() {
  const known = ['workbuddy', 'link', 'add', 'status', 'stop', 'uninstall', 'port', 'no-autostart', 'no-open'];
  const bad = argv.find((a, i) => (a.startsWith('--') ? !known.includes(a.slice(2)) : !['--port', '--add'].includes(argv[i - 1])));
  if (bad) die(`不认识的选项 ${bad}`);
  let port = Number(opt('port') || envGet('PORT') || 3700);
  if (!Number.isInteger(port) || port < 1 || port > 65535) die('端口不对');

  if (has('status')) { return say(running() && await healthy(port) ? `✓ 掌盒正在运行：http://localhost:${port}` : '✗ 掌盒没有运行'); }
  if (has('stop') || has('uninstall')) {
    await stopService();
    if (has('uninstall')) {
      autostart(false);
      if (WIN && helperLink().includes(path.join(SERVER, 'helper'))) execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PS1, '-Uninstall'], { stdio: 'ignore', windowsHide: true });
    }
    say(has('uninstall') ? `✓ 已停止并取消开机自启。数据还在 ${DATA}，不要了再自己删` : '✓ 已停止');
    return;
  }

  if (has('link') || has('add')) {
    if (!await healthy(port)) die('掌盒没有运行，请先运行一次安装命令');
  } else {
    await stopService();
    await installDeps();
    if (!await portFree(port)) {
      if (opt('port') || envGet('PORT')) die(`端口 ${port} 被别的程序占用了，用 --port 换一个`);
      const from = port;
      while (port < from + 20 && !await portFree(port)) port += 1;
      if (port === from + 20) die('找不到空闲端口，用 --port 指定一个');
    }
    envSet('PORT', port);
    // 个人用不需要手机号；自己配了短信服务的不改
    if (!envGet('PB_LOGIN') && !envGet('ALIYUN_ACCESS_KEY_ID')) envSet('PB_LOGIN', 'link');
  }

  process.env.PORT = String(port);
  await import('../lib/env.js');
  const db = await import('../lib/db.js');
  const auth = await import('../lib/auth.js');
  await db.migrate();
  const owner = await auth.findUserByPhone(auth.OWNER_PHONE) || await auth.createUser(auth.OWNER_PHONE);
  if (has('add')) {
    const name = opt('add');
    const phone = auth.localPhone(name);
    if (phone === auth.OWNER_PHONE) die('换一个名字');
    const user = await auth.findUserByPhone(phone) || await auth.createUser(phone);
    await connectPage(port, user, auth, auth.maskPhone(phone));
    await db.close();
    openPage();
    return say(`✓ 「${auth.maskPhone(phone)}」的二维码页面：${PAGE}\n让他用自己的手机扫码，他的小应用和数据别人看不到。`);
  }
  if (!has('link')) {
    // 装的人就是管理员
    const admins = envGet('PB_ADMIN_PHONES').split(',').map((s) => s.trim()).filter(Boolean);
    if (!admins.includes(auth.OWNER_PHONE)) envSet('PB_ADMIN_PHONES', [...admins, auth.OWNER_PHONE].join(','));
    startService();
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) { await sleep(500); ok = await healthy(port); }
    if (!ok) die(`服务没有启动起来，看日志：${path.join(DATA, 'server.log')}`);
    say(`✓ 掌盒已在后台运行：http://localhost:${port}`);
    if (!has('no-autostart')) {
      try { autostart(true); say('✓ 已设成开机自启'); } catch { say('! 没能设成开机自启，重启电脑后要再运行一次本命令'); }
    }
  }
  const { phoneBase } = await connectPage(port, owner, auth);
  await db.close();
  if (has('workbuddy')) setupWorkBuddy(port, owner.mcpKey);
  openPage();
  say(`✓ 二维码页面：${PAGE}`);
  say(phoneBase ? `请让用户用手机扫这个页面上的二维码（手机地址 ${phoneBase}）。` : '! 没找到局域网地址，电脑连上 Wi-Fi 后加 --link 重新生成二维码');
}

// 不直接 process.exit：Windows 上刚发完网络请求就强制退出，Node 偶尔会崩溃，看起来像安装失败
try { await main(); } catch (e) {
  console.error(e instanceof Stop || e.name === 'AuthError' || e.status ? `✗ ${e.message}` : e);
  process.exitCode = 1;
}
setTimeout(() => process.exit(), 1500).unref();
