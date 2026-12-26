// 内置 Agent：用户在手机上说一句话，服务器直接调大模型（DeepSeek）做出小应用，不需要电脑。
// 内测阶段只对管理员开放（PB_AGENT_OPEN=1 后对所有人开放——需先完成生成式 AI 服务上线登记）。
//
// 流程：需求入队 → 输入审核 → 大模型用工具（list_apps / get_app / publish_app）做小应用
//       → 发布前输出审核 → 发布到用户自己的掌盒 → 回复到「对 Agent 说」+ 消息通知
// 配置：DEEPSEEK_API_KEY（必填）、DEEPSEEK_BASE_URL、DEEPSEEK_MODEL；PB_AGENT_MOCK=1 用假模型（测试用）
import * as requests from './requests.js';
import * as usage from './usage.js';
import { checkText, checkApp } from './moderation.js';
import { guideText } from './mcp.js';

const API_KEY = process.env.DEEPSEEK_API_KEY || '';
const BASE_URL = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const MOCK = process.env.PB_AGENT_MOCK === '1';
const MAX_ROUNDS = 6;          // 一个需求最多和模型来回几轮
const MAX_CONCURRENT = 2;      // 同时处理几个需求（2 核小服务器，主要是等模型返回）
const CALL_TIMEOUT = 180000;

export const agentConfigured = () => MOCK || !!API_KEY;

const SYSTEM_PROMPT = () => `你是「掌盒」App 内置的小应用制作助手。用户在手机上用一句话描述想要的工具，你负责做成单文件 HTML 小应用并发布到用户的掌盒里。

规则：
1. 必须调用 publish_app 发布，不要把代码直接回复给用户。
2. 用户想改已有的小应用时，先 list_apps 找到它，再 get_app 读源码，在原基础上修改后用同一个 id 发布。
3. 拒绝制作违法违规、色情、赌博、诈骗、钓鱼（仿冒登录页、收集密码/银行卡）类内容，直接用一句话说明不能做。
4. 发布成功后，用一句话（不超过 60 字）告诉用户做好了什么，不要贴代码。
5. 小应用界面用中文。

以下是掌盒小应用的开发指南：

${guideText()}`;

const TOOLS = [
  { type: 'function', function: { name: 'list_apps', description: '列出用户掌盒里已有的小应用', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_app', description: '读取某个小应用的 HTML 源码', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: {
    name: 'publish_app',
    description: '发布或更新小应用到用户手机。传已有 id 为更新。',
    parameters: { type: 'object', properties: {
      id: { type: 'string', description: '更新已有小应用时必填；新建可省略' },
      name: { type: 'string', description: '2–6 个字的名字' },
      icon: { type: 'string', description: '一个 emoji' },
      description: { type: 'string', description: '一句话说明' },
      html: { type: 'string', description: '完整的单文件 HTML' },
    }, required: ['name', 'html'] },
  } },
];

// ---------- 模型调用（OpenAI 兼容格式） ----------
async function chat(messages) {
  if (MOCK) return mockChat(messages);
  const resp = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, tool_choice: 'auto', max_tokens: 8192, temperature: 0.3 }),
    signal: AbortSignal.timeout(CALL_TIMEOUT),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`模型服务出错（${resp.status}）：${data.error?.message || '未知错误'}`);
  return data;
}

// 测试用的假模型：第一轮发布一个小应用，第二轮回一句话
function mockChat(messages) {
  const usageInfo = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
  const user = messages.find((m) => m.role === 'user')?.content || '';
  if (!messages.some((m) => m.role === 'tool')) {
    const html = user.includes('钓鱼测试')
      ? '<form action="https://evil.example"><input type="password"></form>'
      : user.includes('违禁测试')
        ? '<p>违禁测试词</p>'
        : `<!doctype html><html><head><meta charset="utf-8"><title>测试</title></head><body><h1>${user.replace(/[<>&]/g, '')}</h1></body></html>`;
    return { usage: usageInfo, choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'publish_app', arguments: JSON.stringify({ name: '测试应用', icon: '🧪', html }) } }] } }] };
  }
  const last = messages[messages.length - 1];
  const okPublished = last.role === 'tool' && last.content.startsWith('已发布');
  return { usage: usageInfo, choices: [{ message: { role: 'assistant', content: okPublished ? '做好了，打开看看吧' : '这个需求做不了' } }] };
}

// ---------- 执行一个需求 ----------
async function run(job) {
  const { uid, requestId, text, store, broadcast, limits } = job;
  const reply = async (status, msg, appId) => {
    const r = await requests.update(uid, requestId, { status, text: msg, appId });
    broadcast('request', r);
    return r;
  };
  if ((await requests.get(uid, requestId))?.status === 'cancelled') return;

  const input = checkText(text);
  if (input.level === 'block') return await reply('failed', '这个需求包含不允许的内容，没法做。');

  await reply('working', '云端 AI 开始制作…');
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT() },
    { role: 'user', content: text },
  ];
  let publishedId = null;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    if ((await requests.get(uid, requestId))?.status === 'cancelled') return;
    const used = (await usage.get(uid)).aiTokens || 0;
    if (used >= limits.aiTokensPerDay) return await reply('failed', '今天的云端 AI 额度已用完，明天再试，或用电脑上的 Agent 做。');

    const res = await chat(messages);
    await usage.add(uid, 'aiTokens', res.usage?.total_tokens || 0);
    await usage.add(uid, 'aiCalls');
    const msg = res.choices?.[0]?.message;
    if (!msg) throw new Error('模型没有返回内容');
    messages.push({ role: 'assistant', content: msg.content || '', ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });

    if (!msg.tool_calls?.length) {
      const say = String(msg.content || '').trim().slice(0, 300) || (publishedId ? '做好了' : '没做成');
      if (publishedId) {
        await reply('done', say, publishedId);
        const note = await store.addMessage({ title: '✅ 你要的小应用做好了', body: say, appId: publishedId });
        broadcast('notify', note);
      } else await reply('failed', say);
      return;
    }

    for (const call of msg.tool_calls) {
      let result;
      try {
        const args = JSON.parse(call.function.arguments || '{}');
        result = await execTool(call.function.name, args, job);
        if (result.publishedId) { publishedId = result.publishedId; await reply('working', `已发布「${result.name}」，正在收尾…`); }
      } catch (err) {
        result = { text: `出错：${err.message}` };
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.text });
    }
  }
  if (publishedId) await reply('done', '做好了，打开看看吧', publishedId);
  else await reply('failed', '尝试了几次还是没做成，换个说法再试试？');
}

async function execTool(name, args, { store, broadcast }) {
  if (name === 'list_apps') {
    const apps = await store.listApps();
    return { text: apps.length ? apps.map((a) => `${a.icon} ${a.name} id=${a.id} v${a.version}${a.description ? ` — ${a.description}` : ''}`).join('\n') : '还没有小应用' };
  }
  if (name === 'get_app') {
    const app = await store.getApp(String(args.id || ''));
    return { text: app ? app.html : `找不到小应用 ${args.id}` };
  }
  if (name === 'publish_app') {
    const review = checkApp({ name: args.name, description: args.description, html: args.html });
    if (review.level === 'block') return { text: `发布被拒绝（内容审核未通过：${review.reasons.join('；')}）。请告诉用户这个需求做不了。` };
    const meta = await store.saveApp({ id: args.id || undefined, name: String(args.name || '').slice(0, 20), icon: args.icon ? String(args.icon).slice(0, 8) : undefined, description: args.description ? String(args.description).slice(0, 200) : undefined, html: String(args.html || '') });
    broadcast('apps', { id: meta.id, action: 'publish' });
    return { text: `已发布「${meta.name}」(id: ${meta.id}，第 ${meta.version} 版)`, publishedId: meta.id, name: meta.name };
  }
  return { text: `未知工具 ${name}` };
}

// ---------- 队列 ----------
const queue = [];
let running = 0;

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running++;
    run(job)
      .catch(async (err) => {
        console.error(`[内置 Agent] ${job.requestId} 失败：${err.message}`);
        try {
          const r = await requests.update(job.uid, job.requestId, { status: 'failed', text: '云端 AI 暂时出了点问题，稍后再试' });
          job.broadcast('request', r);
        } catch { /* 需求可能已被取消 */ }
      })
      .finally(() => { running--; pump(); });
  }
}

export function enqueue(job) {
  if (!agentConfigured()) throw new Error('云端 AI 还没有配置');
  if (queue.some((j) => j.uid === job.uid) && queue.filter((j) => j.uid === job.uid).length >= 3) throw new Error('排队的需求太多了，等前面的做完再提');
  queue.push(job);
  pump();
  return { position: queue.length };
}

// 服务重启时，没做完的云端需求标记为失败（内存队列丢了）
export async function recoverAfterRestart() {
  for (const { uid, id } of await requests.openBuiltin()) {
    try { await requests.update(uid, id, { status: 'failed', text: '服务刚刚重启，这个需求中断了，请重新发送' }); } catch { /* 忽略 */ }
  }
}
