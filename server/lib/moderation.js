// 内容审核：分享出去（别人能看到）之前先过这里；以后内置 Agent 的输入输出也走这里。
// 两层：
//   1. 本地规则（总是开启）：敏感词 + 小应用代码里的高危写法（挖矿、钓鱼表单、跳转外站等）
//   2. 云端审核（可选）：配置了 PB_MODERATION_PROVIDER 后调用，目前留好接口，商用前接阿里云内容安全
// 结果：pass 直接通过；review 需要人工审核；block 直接拒绝。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './store.js';

// 敏感词表：data/moderation-words.txt，每行一个词，行首写 "block:" 表示命中直接拒绝，否则转人工。
// 不放进代码仓库，管理员按需维护；文件改了自动生效。
const WORDS_FILE = path.join(ROOT, 'moderation-words.txt');
let wordsCache = { mtime: 0, block: [], review: [] };

function loadWords() {
  let st;
  try { st = fs.statSync(WORDS_FILE); } catch { return wordsCache; }
  if (st.mtimeMs === wordsCache.mtime) return wordsCache;
  const block = [], review = [];
  for (const line of fs.readFileSync(WORDS_FILE, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('block:')) block.push(t.slice(6).trim().toLowerCase());
    else review.push(t.toLowerCase());
  }
  wordsCache = { mtime: st.mtimeMs, block: block.filter(Boolean), review: review.filter(Boolean) };
  return wordsCache;
}

// 代码里的高危写法。小应用本身在沙箱里跑，这些主要防的是「分享给别人后坑别人」。
const CODE_RULES = [
  { level: 'block', reason: '疑似挖矿脚本', re: /coinhive|cryptonight|coin-?imp|webminepool|miner\.start\s*\(/i },
  { level: 'review', reason: '包含密码输入框（分享给他人时可能用于钓鱼）', re: /<input[^>]+type\s*=\s*["']?password/i },
  { level: 'review', reason: '表单提交到外部网站', re: /<form[^>]+action\s*=\s*["']?https?:\/\//i },
  { level: 'review', reason: '页面会跳转到外部网站', re: /(?:location(?:\.href)?\s*=|location\.(?:assign|replace)\s*\()\s*["'`]https?:\/\//i },
  { level: 'review', reason: '内嵌外部网页', re: /<iframe[^>]+src\s*=\s*["']?https?:\/\//i },
  { level: 'review', reason: '包含经过混淆的代码', re: /eval\s*\(\s*(?:atob|unescape|decodeURIComponent)\s*\(|\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){40,}/i },
  { level: 'review', reason: '涉及收款 / 转账信息', re: /收款码|转账到|银行卡号|支付宝账号|微信号[:：]\s*\w{5,}/ },
];

const rank = { pass: 0, review: 1, block: 2 };
const worse = (a, b) => (rank[b] > rank[a] ? b : a);

// 文本审核：小应用名字、简介、内置 Agent 的输入等
export function checkText(text) {
  const t = String(text || '').toLowerCase();
  const { block, review } = loadWords();
  const reasons = [];
  let level = 'pass';
  for (const w of block) if (t.includes(w)) { level = 'block'; reasons.push(`包含禁用词「${w}」`); }
  for (const w of review) if (t.includes(w)) { level = worse(level, 'review'); reasons.push(`包含敏感词「${w}」`); }
  return { level, reasons };
}

// 小应用审核：HTML 里能看到的文字 + 代码规则
export function checkApp({ name, description, html }) {
  const visible = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  // 脚本里的字符串常量也可能是给用户看的文字，一并检查
  const strings = (String(html || '').match(/(["'`])(?:(?!\1)[^\\\n]|\\.){2,200}\1/g) || []).join(' ');
  const text = checkText(`${name || ''}\n${description || ''}\n${visible}\n${strings}`);
  let level = text.level;
  const reasons = [...text.reasons];
  for (const r of CODE_RULES) {
    if (r.re.test(html || '')) { level = worse(level, r.level); reasons.push(r.reason); }
  }
  return { level, reasons: [...new Set(reasons)].slice(0, 10), provider: 'local' };
}

// 云端审核接口（预留）。返回值格式同 checkApp；没配置时直接返回 null 表示跳过。
async function cloudCheck(/* { name, description, html } */) {
  const provider = process.env.PB_MODERATION_PROVIDER;
  if (!provider) return null;
  // TODO 商用前接入阿里云内容安全（文本审核增强版），需要企业实名的阿里云账号开通服务。
  console.warn(`[审核] 未实现的云端审核服务：${provider}，已跳过`);
  return null;
}

// 完整审核：本地规则 + 云端（如有），取更严的结果
export async function reviewApp(app) {
  const local = checkApp(app);
  if (local.level === 'block') return local;
  const cloud = await cloudCheck(app).catch((err) => ({ level: 'review', reasons: [`云端审核失败：${err.message}`], provider: 'cloud' }));
  if (!cloud) return local;
  return { level: worse(local.level, cloud.level), reasons: [...local.reasons, ...cloud.reasons], provider: `local+${cloud.provider}` };
}
