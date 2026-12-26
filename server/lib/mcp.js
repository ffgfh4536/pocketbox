// MCP 工具定义：任何支持 MCP 的 Agent（WorkBuddy、Claude、Cursor……）都能通过这些工具把小应用发到手机上。
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { WIDGET_KEY, normalizeWidget } from './widget.js';
import * as requests from './requests.js';
import * as shares from './shares.js';

const GUIDE_FILE = new URL('../skill/pocketbox/SKILL.md', import.meta.url);

export function guideText() {
  // 去掉 SKILL.md 的 frontmatter，剩下的正文就是给 Agent 看的开发指南
  return fs.readFileSync(GUIDE_FILE, 'utf8').replace(/^---[\s\S]*?---\s*/, '');
}

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

function guarded(fn) {
  return async (args) => {
    try { return await fn(args); } catch (err) { return fail(err.message); }
  };
}

// store 和 broadcast 都已绑定到 MCP 密钥对应的用户，工具只能动这个用户自己的小应用
export function createMcpServer({ uid, store, broadcast }) {
  const server = new McpServer({ name: 'pocketbox', version: '0.1.0' });

  server.registerTool('get_app_guide', {
    title: '获取掌盒小应用开发指南',
    description: '第一次为掌盒（PocketBox）手机容器做小应用前必须先调用：返回小应用格式、手机能力接口 window.pb 的用法和设计要求。',
    inputSchema: {},
  }, guarded(async () => ok(guideText())));

  server.registerTool('publish_app', {
    title: '发布或更新手机小应用',
    description: '把一个单文件 HTML 小应用发布到用户手机上的掌盒 App，手机会实时出现或刷新。'
      + '传入已有 id 即为更新。html 必须是完整、自包含的移动端页面；存数据用 window.pb.storage（不能用 localStorage）。'
      + '不熟悉格式时先调用 get_app_guide。',
    inputSchema: {
      id: z.string().optional().describe('小应用 id，小写字母/数字/短横线；更新已有小应用时必填，新建可省略'),
      name: z.string().max(20).describe('显示在手机桌面上的名字，建议 2–6 个字'),
      icon: z.string().max(8).optional().describe('一个 emoji 作为图标'),
      description: z.string().max(200).optional().describe('一句话说明'),
      html: z.string().describe('完整的单文件 HTML（内联 CSS/JS，可从 CDN 引库）'),
      initial_data: z.record(z.string(), z.any()).optional().describe('可选：写入小应用存储的初始数据，键值对'),
    },
  }, guarded(async ({ id, name, icon, description, html, initial_data }) => {
    const meta = await store.saveApp({ id, name, icon, description, html });
    for (const [k, v] of Object.entries(initial_data || {})) await store.kvSet(meta.id, k, v);
    broadcast('apps', { id: meta.id, action: 'publish' });
    if (meta.blocked) return ok(`已保存「${meta.name}」，但这个小应用已被平台下架（原因：${meta.blocked.reason}），用户暂时无法打开。请修改内容后联系平台申诉。`);
    return ok(`已发布「${meta.name}」(id: ${meta.id}，第 ${meta.version} 版)。用户手机上的掌盒会自动刷新。`);
  }));

  server.registerTool('list_apps', {
    title: '列出手机上的小应用',
    description: '列出掌盒里已发布的全部小应用（id、名字、图标、版本、更新时间）。',
    inputSchema: {},
  }, guarded(async () => {
    const apps = await store.listApps();
    if (!apps.length) return ok('还没有任何小应用。');
    return ok(apps.map((a) => `${a.icon} ${a.name}  id=${a.id}  v${a.version}  ${new Date(a.updatedAt).toLocaleString('zh-CN')}${a.description ? `  — ${a.description}` : ''}`).join('\n'));
  }));

  server.registerTool('get_app', {
    title: '读取小应用源码',
    description: '读取某个小应用当前的 HTML 源码，用于在其基础上修改后再 publish_app。',
    inputSchema: { id: z.string() },
  }, guarded(async ({ id }) => {
    const app = await store.getApp(id);
    return app ? ok(app.html) : fail(`找不到小应用 ${id}`);
  }));

  server.registerTool('list_versions', {
    title: '查看小应用历史版本',
    description: '列出某个小应用最近的历史版本（版本号、时间、大小）。用户说「改坏了、退回上一版」时先用它查看，再用 restore_version 回滚。',
    inputSchema: { id: z.string() },
  }, guarded(async ({ id }) => {
    const list = await store.listVersions(id);
    if (!list) return fail(`找不到小应用 ${id}`);
    return ok(list.map((v) => `v${v.version}  ${new Date(v.at).toLocaleString('zh-CN')}  ${Math.ceil(v.bytes / 1024)}KB`).join('\n'));
  }));

  server.registerTool('restore_version', {
    title: '回滚小应用到历史版本',
    description: '把小应用恢复成某个历史版本的内容（会生成一个新版本，原有历史不变）。只在用户要求回退时使用。',
    inputSchema: { id: z.string(), version: z.number().int().positive() },
  }, guarded(async ({ id, version }) => {
    const meta = await store.restoreVersion(id, version);
    broadcast('apps', { id, action: 'publish' });
    return ok(`已把「${meta.name}」恢复为 v${version} 的内容（现为第 ${meta.version} 版）。`);
  }));

  server.registerTool('delete_app', {
    title: '删除小应用',
    description: '从手机上删除一个小应用及其数据。只在用户明确要求删除时使用。',
    inputSchema: { id: z.string() },
  }, guarded(async ({ id }) => {
    await shares.removeByOwner(uid, id);
    if (!(await store.deleteApp(id))) return fail(`找不到小应用 ${id}`);
    broadcast('apps', { id, action: 'delete' });
    return ok(`已删除 ${id}`);
  }));

  server.registerTool('get_app_data', {
    title: '读取小应用数据',
    description: '读取某个小应用在手机上通过 pb.storage 保存的全部数据（JSON），比如用户记的账、打的卡。',
    inputSchema: { id: z.string() },
  }, guarded(async ({ id }) => ok(JSON.stringify(await store.kvAll(id), null, 2))));

  server.registerTool('set_app_data', {
    title: '写入小应用数据',
    description: '往某个小应用的存储里写一个键值（value 为 null 则删除该键）。手机上正打开的小应用会收到 data 事件并可立即刷新，'
      + '适合 Agent 定期把报告、行情、待办等推到手机看板上。',
    inputSchema: {
      id: z.string(),
      key: z.string(),
      value: z.any().describe('任意可 JSON 序列化的值；null 表示删除'),
    },
  }, guarded(async ({ id, key, value }) => {
    if (!(await store.getApp(id))) return fail(`找不到小应用 ${id}`);
    await store.kvSet(id, key, value === null ? undefined : value);
    broadcast('data', { id, key });
    return ok(`已写入 ${id}.${key}`);
  }));

  server.registerTool('set_widget', {
    title: '更新桌面卡片',
    description: '设置某个小应用在用户手机桌面卡片上显示的内容（用户把该小应用添加为桌面卡片后可见）。'
      + '卡片是原生模板，只接受三种结构：'
      + 'number 大数字 {type:"number", title, value, unit?, sub?}；'
      + 'progress 进度 {type:"progress", title, value, max, unit?, sub?}；'
      + 'list 列表 {type:"list", title, items:[文字 或 {text, done}], style?:"todo"|"bullet"|"number", sub?}（最多 12 条，每条 ≤60 字；小卡片只显示前几条，用户可把卡片拉大或添加大卡片看全部）。'
      + '适合把看板数字、今日进度、待办推到用户桌面。widget 传 null 表示清除。',
    inputSchema: {
      id: z.string().describe('小应用 id'),
      widget: z.any().describe('卡片数据，见工具说明；null 表示清除'),
    },
  }, guarded(async ({ id, widget }) => {
    if (!(await store.getApp(id))) return fail(`找不到小应用 ${id}`);
    const w = widget == null ? undefined : normalizeWidget(widget);
    await store.kvSet(id, WIDGET_KEY, w);
    broadcast('widget', { id });
    return ok(w ? `已更新「${id}」的桌面卡片：${JSON.stringify(w)}` : `已清除「${id}」的桌面卡片`);
  }));

  server.registerTool('list_requests', {
    title: '查看手机上提的需求',
    description: '列出用户在手机掌盒「对 Agent 说」里提的需求（最近 20 条，含编号、内容、状态）。',
    inputSchema: {},
  }, guarded(async () => {
    const list = (await requests.list(uid)).slice(0, 20);
    if (!list.length) return ok('还没有需求。');
    return ok(list.map((r) => `${r.id}  [${r.status}]  ${r.text}${r.appId ? `  → ${r.appId}` : ''}`).join('\n'));
  }));

  server.registerTool('reply_request', {
    title: '回复手机上提的需求',
    description: '把处理进度或结果回复到用户手机的「对 Agent 说」对话里。开始做时用 status="working"；'
      + '做好并已用 publish_app 发布后用 status="done" 并带上 app_id，用户可以一点打开；做不了用 status="failed" 说明原因。',
    inputSchema: {
      request_id: z.string().describe('需求编号，形如 r_xxxxxxxxxx'),
      text: z.string().max(500).describe('给用户看的一句话，例如「脑筋急转弯做好了，共 20 道题」'),
      status: z.enum(['working', 'done', 'failed']).optional().describe('不填则只追加说明、不改状态'),
      app_id: z.string().optional().describe('做好的小应用 id（status 为 done 时建议填写）'),
    },
  }, guarded(async ({ request_id, text, status, app_id }) => {
    if (app_id && !(await store.getApp(app_id))) return fail(`找不到小应用 ${app_id}，请先用 publish_app 发布`);
    const r = await requests.update(uid, request_id, { status, text, appId: app_id });
    broadcast('request', r);
    if (status === 'done') {
      const msg = await store.addMessage({ title: '✅ 你要的小应用做好了', body: text, appId: app_id || null });
      broadcast('notify', msg);
    }
    return ok(`已回复到用户手机（需求状态：${r.status}）`);
  }));

  server.registerTool('send_notification', {
    title: '给手机发通知',
    description: '向用户手机上的掌盒发送一条通知（进入消息列表并弹出提醒）。可关联某个小应用，用户点击后打开它。',
    inputSchema: {
      title: z.string().max(60),
      body: z.string().max(500).optional(),
      app_id: z.string().optional().describe('可选：点击通知时打开的小应用 id'),
    },
  }, guarded(async ({ title, body, app_id }) => {
    const msg = await store.addMessage({ title, body, appId: app_id });
    broadcast('notify', msg);
    return ok('通知已发送。');
  }));

  return server;
}
