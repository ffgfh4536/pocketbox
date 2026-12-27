// 在后台看着掌盒服务：意外退出就重新拉起，输出写进 data/server.log。由 setup.js 启动，一般不用手动运行。
// 要停下来就建一个 data/run.stop 文件（setup.js --stop 就是这么做的），这样不会误杀别的程序。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
process.chdir(ROOT);
await import('../lib/env.js');
const DATA = path.resolve(process.env.POCKETBOX_DATA || 'data');
fs.mkdirSync(DATA, { recursive: true });
const [LOG, PID, STOP] = ['server.log', 'run.json', 'run.stop'].map((f) => path.join(DATA, f));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 已经有一个在运行就不重复启动（心跳文件 10 秒内更新过才算，避免重启电脑后进程号被别的程序占用）
try {
  const old = JSON.parse(fs.readFileSync(PID, 'utf8'));
  if (alive(old.pid) && Date.now() - fs.statSync(PID).mtimeMs < 10000) process.exit(0);
} catch { /* 没有在运行 */ }
fs.rmSync(STOP, { force: true });
fs.writeFileSync(PID, JSON.stringify({ pid: process.pid }));

if (fs.existsSync(LOG) && fs.statSync(LOG).size > 5 * 1024 * 1024) fs.renameSync(LOG, `${LOG}.old`);
const out = fs.openSync(LOG, 'a', 0o600);
let child = null, stopping = false;
function start() {
  child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', out, out], windowsHide: true });
  child.on('exit', () => {
    child = null;
    if (stopping) finish(); else setTimeout(() => { if (!stopping) start(); }, 5000);
  });
}
function finish() {
  fs.rmSync(PID, { force: true });
  fs.rmSync(STOP, { force: true });
  process.exit(0);
}
function stop() {
  if (stopping) return;
  stopping = true;
  if (child) child.kill(); else finish();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
setInterval(() => {
  if (fs.existsSync(STOP)) return stop();
  const now = new Date();
  try { fs.utimesSync(PID, now, now); } catch { /* 下一秒再试 */ }
}, 1000);
start();
