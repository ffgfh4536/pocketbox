// 测试 stdio 转接器：node scripts/test-bridge.js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'bridge-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['scripts/stdio-bridge.js'] }));
const { tools } = await client.listTools();
console.log('tools via stdio:', tools.map((t) => t.name).join(', '));
const r = await client.callTool({ name: 'list_apps', arguments: {} });
console.log(r.content[0].text);
await client.close();
