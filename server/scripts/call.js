// 调用单个 MCP 工具，便于调试：node scripts/call.js <工具名> '<JSON 参数>'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [name, json = '{}'] = process.argv.slice(2);
const client = new Client({ name: 'call', version: '0.0.1' });
const requestInit = process.env.PB_KEY ? { headers: { 'x-pb-key': process.env.PB_KEY } } : undefined;
await client.connect(new StreamableHTTPClientTransport(new URL(`${process.env.PB_URL || 'http://localhost:3700'}/mcp`), { requestInit }));
const r = await client.callTool({ name, arguments: JSON.parse(json) });
console.log(r.content.map((c) => c.text).join('\n'));
await client.close();
