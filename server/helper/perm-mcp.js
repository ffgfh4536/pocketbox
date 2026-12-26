// 电脑 Claude 的权限确认：Claude Code 用 --permission-prompt-tool 调这里的 approve 工具，
// 这里再问本机的电脑助手（PB_PERM_URL，只监听 127.0.0.1，带一次性令牌），电脑助手转到手机上让用户点「允许 / 拒绝」。
// 极简的 MCP 服务器（stdio，一行一个 JSON-RPC 消息），不依赖第三方包。
import readline from 'node:readline';

const URL_ = process.env.PB_PERM_URL;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function ask(args) {
  try {
    const res = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    return await res.json();
  } catch (e) {
    return { behavior: 'deny', message: `电脑助手没有响应：${e.message}` };
  }
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'pocketbox-permission', version: '1.0.0' } } });
  }
  if (m.method === 'tools/list') {
    return send({ id: m.id, result: { tools: [{
      name: 'approve',
      description: '把需要确认的操作转到用户手机上确认',
      inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
    }] } });
  }
  if (m.method === 'tools/call') {
    const r = await ask(m.params?.arguments || {});
    return send({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(r) }] } });
  }
  if (m.method === 'ping') return send({ id: m.id, result: {} });
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `不支持 ${m.method}` } });
});
