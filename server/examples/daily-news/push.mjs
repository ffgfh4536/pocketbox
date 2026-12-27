// 「每日新闻」推送脚本：你的 Agent 整理好 JSON，由它检查后推到手机。只收国内新闻，见下面的 DOMESTIC。
//   node push.mjs publish              把小应用发布到自己的掌盒（第一次用，或改了 app.html 之后）
//   node push.mjs brief <brief.json>   推送早报（一组新闻）
//   node push.mjs flash <flash.json>   推送快讯（一条或几条突发重要新闻）
//   node push.mjs recent [小时数]       列出最近已推送的新闻和正在追踪的事件（默认 48 小时），用来去重、沿用事件名
//   node push.mjs feedback             列出用户点过的「感兴趣 / 不感兴趣」和收藏，用来调整选题
// 服务地址和密钥：环境变量 PB_URL、PB_KEY；没设就读电脑助手的配置 helper/config.json。
// 数据格式见 README.md。所有内容都留在信息流里，新的在上面；按存储空间自动删最旧的（收藏的另存，不会被删）。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { existsSync, readFileSync } from 'node:fs';

const APP_ID = 'daily-news';
const TOTAL_BYTES = 900 * 1024; // 免费版小应用存储上限 1MB，留余量
const TOPIC_KEEP = 20;  // 每个事件最多记 20 次进展
const TOPIC_MAX = 60;   // 最多追踪 60 个事件
const TOPIC_DAYS = 45;  // 45 天没新进展的事件不再追踪

// 只收国内新闻：每条都必须带原文链接，而且来自下面这些国内媒体或政府网站（含子域名）
const DOMESTIC = ['news.cn', 'xinhuanet.com', 'people.com.cn', 'people.cn', 'cctv.com', 'cctv.cn', 'chinanews.com.cn', 'chinanews.com',
  'cnr.cn', 'gmw.cn', 'ce.cn', 'china.com.cn', 'youth.cn', 'stdaily.com', 'gov.cn'];
const isDomestic = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !u.username && DOMESTIC.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
  } catch { return false; }
};

const bj = (iso) => new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const size = (v) => Buffer.byteLength(JSON.stringify(v ?? null));
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

const [mode, arg] = process.argv.slice(2);
if (!['publish', 'brief', 'flash', 'recent', 'feedback'].includes(mode) || (['brief', 'flash'].includes(mode) && !arg)) {
  console.error('用法：node push.mjs publish | brief <文件> | flash <文件> | recent [小时] | feedback');
  process.exit(1);
}
try { await main(); } catch (e) { console.error(e.message); process.exitCode = 1; }

function config() {
  if (process.env.PB_KEY) return { url: process.env.PB_URL || 'http://localhost:3700', key: process.env.PB_KEY };
  const file = new URL('../../helper/config.json', import.meta.url);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  throw new Error('没有密钥：设置环境变量 PB_URL 和 PB_KEY，或先配好电脑助手的 helper/config.json');
}

async function main() {
  const draft = ['brief', 'flash'].includes(mode) ? read(arg) : null; // 先检查，不合格就不连服务器
  const cfg = config();
  const client = new Client({ name: 'daily-news-push', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${cfg.url.replace(/\/$/, '')}/mcp`), { requestInit: { headers: { 'x-pb-key': cfg.key } } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.map((c) => c.text).join('\n');
    if (r.isError) throw new Error(`${name} 失败：${text}`);
    return text;
  };
  try {
    if (mode === 'publish') {
      const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
      console.log(await call('publish_app', { id: APP_ID, name: '每日新闻', icon: '📰', description: '国内重要新闻早报和快讯', html }));
      return;
    }
    const all = JSON.parse(await call('get_app_data', { id: APP_ID }));
    const entries = Object.entries(all).filter(([k]) => k.startsWith('e:')).map(([, v]) => v).sort((a, b) => b.time.localeCompare(a.time));
    if (mode === 'recent') recent(all, entries);
    else if (mode === 'feedback') feedback(all);
    else await push(draft, all, entries, call);
  } finally {
    await client.close();
  }
}

function recent(all, entries) {
  const since = Date.now() - (Number(arg) || 48) * 3600e3;
  for (const e of entries.filter((x) => Date.parse(x.time) >= since)) {
    console.log(`[${e.kind === 'brief' ? '早报' : '快讯'} ${bj(e.time)}]`);
    for (const it of e.items) console.log(`  - ${it.title}${it.topic ? `  〔${it.topic}〕` : ''}`);
  }
  const topics = Object.entries(all.topics || {}).sort((a, b) => b[1].at(-1).time.localeCompare(a[1].at(-1).time));
  if (topics.length) {
    console.log('\n正在追踪的事件（同一事件的新进展请沿用这里的名字）：');
    for (const [name, list] of topics.slice(0, 30)) console.log(`  〔${name}〕 ${list.length} 次进展，最近 ${bj(list.at(-1).time)}：${list.at(-1).title}`);
  }
}

function feedback(all) {
  const fb = Object.values(all.feedback || {}).sort((a, b) => b.time.localeCompare(a.time));
  const label = (x) => [x.tag, x.topic].filter(Boolean).join('/') || '未分类';
  const show = (title, list) => {
    console.log(`${title}（${list.length}）`);
    for (const f of list.slice(0, 40)) console.log(`  - [${label(f)}] ${f.title}（${f.source}）`);
  };
  show('👍 感兴趣', fb.filter((f) => f.vote === 1));
  show('👎 不感兴趣', fb.filter((f) => f.vote === -1));
  const favs = all.favs || [];
  console.log(`★ 收藏（${favs.length}）`);
  for (const f of favs.slice(0, 30)) console.log(`  - [${label(f.it)}] ${f.it.title}`);
}

// 读取并检查一期早报或快讯
function read(file) {
  const input = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(input.items) || !input.items.length) throw new Error('没有新闻条目（items）');
  if (mode === 'brief' && !/^\d{4}-\d{2}-\d{2}$/.test(input.date || '')) throw new Error('早报 date 必须是 YYYY-MM-DD');
  // 只留认识的字段
  const items = input.items.map((it, i) => {
    const bad = (why) => { throw new Error(`第 ${i + 1} 条${why}`); };
    for (const k of ['title', 'summary', 'detail', 'source', 'url']) if (typeof it[k] !== 'string' || !it[k]) bad(`缺少 ${k}`);
    if (!isDomestic(it.url)) bad(`不是国内来源：${it.url}（允许的网站见 push.mjs 里的 DOMESTIC）`);
    if (it.image && !isDomestic(it.image)) bad(`的配图不是国内来源：${it.image}`);
    if (it.views && !Array.isArray(it.views)) bad('的 views 必须是数组');
    if (it.topic && it.topic.length > 16) bad('的 topic 太长（≤16 字）');
    const { title, summary, detail, source, url, image, views, why, tag, topic } = it;
    return { title, summary, detail, source, url, image, views, why, tag, topic };
  });
  return { date: input.date, headline: input.headline || '', items };
}

async function push({ date, headline, items }, all, entries, call) {
  const setKey = (key, value) => call('set_app_data', { id: APP_ID, key, value });
  const now = new Date();
  const stamp = now.toISOString();
  const id = mode === 'brief' ? `brief-${date}` : `flash-${stamp.replace(/\D/g, '').slice(0, 14)}`;
  const entry = { id, kind: mode, time: stamp, ...(mode === 'brief' ? { date, headline } : {}), items: items.map((it, i) => ({ ...it, id: `${id}-${i}` })) };

  // 事件追踪：把带 topic 的条目记到事件时间线（与信息流分开存，信息流清掉后进展摘要还在）
  const topics = all.topics || {};
  for (const name of Object.keys(topics)) topics[name] = topics[name].filter((t) => !t.itemId.startsWith(`${id}-`)); // 重推同一期时去重
  for (const it of entry.items.filter((x) => x.topic)) {
    (topics[it.topic] ||= []).push({ time: stamp, title: it.title, summary: cut(it.summary, 80), itemId: it.id });
    topics[it.topic] = topics[it.topic].slice(-TOPIC_KEEP);
  }
  const topicData = Object.fromEntries(Object.entries(topics).filter(([, l]) => l.length && Date.now() - Date.parse(l.at(-1).time) < TOPIC_DAYS * 864e5)
    .sort((a, b) => b[1].at(-1).time.localeCompare(a[1].at(-1).time)).slice(0, TOPIC_MAX));

  // 按空间删除最旧的信息流（收藏、反馈、事件等其他数据占的空间先扣掉）
  const otherBytes = Object.entries(all).filter(([k]) => !k.startsWith('e:') && k !== 'topics').reduce((s, [, v]) => s + size(v), 0) + size(topicData);
  const others = entries.filter((e) => e.id !== id);
  let total = size(entry) + others.reduce((s, e) => s + size(e), 0);
  let removed = 0;
  while (total > TOTAL_BYTES - otherBytes && others.length) {
    const old = others.pop();
    total -= size(old);
    removed += 1;
    await setKey(`e:${old.id}`, null);
  }
  await setKey(`e:${id}`, entry);
  await setKey('topics', topicData);

  // 桌面卡片：最新的头条，最多 12 条
  const tops = [entry, ...others].flatMap((e) => e.items.map((it) => cut((e.kind === 'flash' ? '⚡' : '') + it.title, 60))).slice(0, 12);
  const hhmm = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' });
  await call('set_widget', { id: APP_ID, widget: { type: 'list', style: 'number', title: '每日新闻', items: tops, sub: `${hhmm} 更新` } });

  await call('send_notification', mode === 'brief'
    ? { title: `📰 ${date.slice(5).replace('-', '月')}日早报`, body: cut(headline || items.map((x) => x.title).slice(0, 3).join('；'), 480), app_id: APP_ID }
    : { title: cut(`⚡ ${items[0].title}`, 60), body: cut(items[0].summary, 480), app_id: APP_ID });
  console.log(`已推送${mode === 'brief' ? '早报' : '快讯'} ${id}：${items.length} 条${removed ? `；已清掉最旧的 ${removed} 组` : ''}`);
}
