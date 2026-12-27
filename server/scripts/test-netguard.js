// 联网转发的内网拦截测试（不需要数据库）。用法：node scripts/test-netguard.js
import http from 'node:http';
import { isPublicIp, publicFetch } from '../lib/netguard.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`); if (!cond) failed += 1; };
const local = http.createServer((req, res) => res.end('内网内容')).listen(0);
await new Promise((r) => local.once('listening', r));
const { port } = local.address();
for (const host of ['127.0.0.1', '127.1', 'localhost', '0.0.0.0', '2130706433', '[::1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[64:ff9b::7f00:1]', '10.0.0.1', '192.168.1.1', '100.100.100.200', '169.254.169.254', '[::ffff:100.100.100.200]', '[2002:7f00:1::]']) {
  const r = await publicFetch(new URL(`http://${host}:${port}/`), { timeout: 3000 }).then((x) => x.body, (e) => e.message);
  check(`拦住 ${host}`, r === '不允许访问内网地址', r);
}
check('公网地址放行', ['8.8.8.8', '223.5.5.5', '2400:3200::1'].every(isPublicIp));
local.close();
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
await new Promise((r) => setTimeout(r, 300)); // Windows 上刚发完请求就退出，Node 偶尔会崩溃
process.exit(failed ? 1 : 0);
