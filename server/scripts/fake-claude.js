// 测试用的假 Claude：模仿 `claude -p --output-format stream-json` 的输出，不调用真实模型。
// 收到的参数追加写到 FAKE_CLAUDE_LOG（每行一个 JSON），供 test-pc.js 检查。
// 消息里含「慢」时等 30 秒（测停止），含「登录」时模拟没登录，
// 含「命令」时像真 Claude 一样通过 --mcp-config 里的权限工具（helper/perm-mcp.js）请求确认后再「执行」。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
let input = '';
for await (const chunk of process.stdin) input += chunk;
// --input-format stream-json：一行一条用户消息，内容里可能有图片
let prompt = input;
let images = [];
if (arg('--input-format') === 'stream-json') {
  const content = JSON.parse(input.trim().split('\n')[0]).message.content;
  prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  images = content.filter((b) => b.type === 'image').map((b) => ({ mediaType: b.source.media_type, bytes: Buffer.from(b.source.data, 'base64').length }));
}
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, prompt, images, cwd: process.cwd() })}\n`);

const sid = arg('--resume') || crypto.randomUUID();
const out = (o) => process.stdout.write(`${JSON.stringify({ ...o, session_id: sid })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 调权限工具：启动 --mcp-config 里的 MCP 服务器，initialize 后调用 approve
async function askPermission(toolName, input) {
  const [, server] = Object.entries(JSON.parse(arg('--mcp-config')).mcpServers)[0];
  const p = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: p.stdout });
  const waiting = new Map();
  lines.on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  const rpc = (id, method, params) => new Promise((resolve) => { waiting.set(id, resolve); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
  const r = await rpc(2, 'tools/call', { name: 'approve', arguments: { tool_name: toolName, input } });
  p.kill();
  return JSON.parse(r.result.content[0].text);
}

out({ type: 'system', subtype: 'init', tools: ['Bash', 'Read'], mcp_servers: [] });
if (prompt.includes('登录')) {
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  process.exit(1);
}
let answer = `收到：${prompt}${images.length ? `（看到 ${images.length} 张图）` : ''}`;
if (prompt.includes('命令')) {
  const input = { command: 'echo 你好' };
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input }] } });
  const mode = arg('--permission-mode');
  const decision = mode === 'bypassPermissions' ? { behavior: 'allow' } : await askPermission('Bash', input);
  answer = decision.behavior === 'allow' ? '命令已执行（被允许）' : `命令没执行：${decision.message}`;
} else {
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'E:\\proj\\package.json' } }] } });
}
if (prompt.includes('慢')) await sleep(30000);
out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
for (const part of [answer.slice(0, 3), answer.slice(3)]) {
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
  await sleep(50);
}
out({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: answer });
