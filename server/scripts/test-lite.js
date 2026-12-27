// 用内置数据库把各项测试同时跑一遍，不需要准备 MySQL。用法：npm run test:lite
import { spawn } from 'node:child_process';

const names = ['netguard', 'multiuser', 'agent', 'pay', 'pc', 'share', 'news'];
const results = await Promise.all(names.map((name) => new Promise((resolve) => {
  let out = '';
  const p = spawn(process.execPath, [`scripts/test-${name}.js`], { env: { ...process.env, PB_TEST_DB: 'sqlite' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (b) => { out += b; });
  p.stderr.on('data', (b) => { out += b; });
  p.on('exit', (code) => resolve({ name, code, out }));
})));
for (const r of results) {
  console.log(`${r.code ? '✗' : '✓'} ${r.name}：${(r.out.match(/^✓/gm) || []).length} 项通过`);
  if (r.code) console.log(r.out);
}
process.exit(results.some((r) => r.code) ? 1 : 0);
