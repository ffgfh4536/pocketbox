// 冒烟测试：模拟一个 Agent 通过 MCP 调用掌盒的全部工具。用法：先 npm start，再 node scripts/smoke.js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = process.env.PB_URL || 'http://localhost:3700';
const client = new Client({ name: 'smoke', version: '0.0.1' });
// 多用户版需要 MCP 密钥：PB_KEY=<密钥> node scripts/smoke.js
const requestInit = process.env.PB_KEY ? { headers: { 'x-pb-key': process.env.PB_KEY } } : undefined;
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));

const text = (r) => r.content.map((c) => c.text).join('\n');
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  console.log(`\n▶ ${name}${r.isError ? '  ✗ ERROR' : ''}\n${text(r).slice(0, 300)}`);
  return r;
};

const { tools } = await client.listTools();
console.log('tools:', tools.map((t) => t.name).join(', '));

await call('get_app_guide');
await call('list_apps');
await call('publish_app', {
  id: 'smoke-test', name: '冒烟测试', icon: '🧪', description: 'smoke',
  html: '<!doctype html><html><head><meta charset="utf-8"></head><body><h1 id="v">…</h1><script>pb.storage.get("n").then(v=>document.getElementById("v").textContent="n="+v);pb.on("data",()=>location.reload())</script></body></html>',
  initial_data: { n: 1 },
});
await call('set_app_data', { id: 'smoke-test', key: 'n', value: 42 });
await call('get_app_data', { id: 'smoke-test' });
await call('set_app_data', { id: 'today-board', key: 'report', value: {
  title: '今日看板', updatedAt: Date.now(),
  kpis: [{ label: '本周营收', value: '¥13,020', trend: '+12.6%' }, { label: '新增客户', value: '21', trend: '+7' }],
  todos: [{ text: '冒烟测试推送的待办', done: false }],
  note: '这条是 smoke.js 通过 MCP 推送的。',
} });
await call('send_notification', { title: '来自 Agent 的通知', body: '看板已更新，点我查看', app_id: 'today-board' });
await call('publish_app', { id: 'Bad Id', name: 'x', html: '<p>x</p>' });
await call('get_app', { id: 'nope' });
await call('delete_app', { id: 'smoke-test' });
await call('list_apps');
await client.close();
