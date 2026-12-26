// stdio 转接器：给只支持本地命令（stdio）方式的 MCP 客户端用，把请求原样转给正在运行的掌盒服务。
// 配置示例：{ "mcpServers": { "pocketbox": { "command": "node", "args": ["<掌盒目录>/scripts/stdio-bridge.js"] } } }
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const url = new URL(`${process.env.PB_URL || 'http://localhost:3700'}/mcp`);
// 掌盒部署在别的机器上时，用配对口令鉴权（本机访问不需要）
const requestInit = process.env.PB_KEY ? { headers: { 'x-pb-key': process.env.PB_KEY } } : undefined;

// 每次调用都新建连接：掌盒服务是无状态的，这样服务重启后转接器也不用跟着重启
async function withRemote(fn) {
  const client = new Client({ name: 'pocketbox-stdio-bridge', version: '0.1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
    return await fn(client);
  } catch (err) {
    throw new Error(`连不上掌盒服务（${url.origin}），请先在掌盒目录运行 npm start。${err.message}`);
  } finally {
    await client.close().catch(() => {});
  }
}

const server = new Server({ name: 'pocketbox', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => withRemote((c) => c.listTools()));
server.setRequestHandler(CallToolRequestSchema, (req) => withRemote((c) => c.callTool(req.params)));
await server.connect(new StdioServerTransport());
