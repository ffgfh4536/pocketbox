// 账号、登录会话、短信验证码。
//   users 表     —— 手机号、MCP 密钥、套餐等
//   sessions 表  —— 只存会话令牌的 SHA-256，数据库泄露也拿不到可用的令牌
//   验证码和频率限制只放内存，服务重启即清空
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { sendCode } from './sms.js';

const SESSION_TTL = 30 * 24 * 3600 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const CODE_RESEND = 60 * 1000;
const CODE_MAX_TRIES = 5;
const CODE_PER_PHONE_DAY = 10;
const CODE_PER_IP_HOUR = 20;
const VERIFY_PER_IP_HOUR = 60;

// 应用商店审核专用账号：固定手机号 + 固定验证码，不发短信（审核员收不到我们的短信）。两个变量都配了才生效。
const REVIEW_PHONE = process.env.PB_REVIEW_PHONE || '';
const REVIEW_CODE = /^\d{6}$/.test(process.env.PB_REVIEW_CODE || '') ? process.env.PB_REVIEW_CODE : '';
const isReview = (phone) => !!(REVIEW_PHONE && REVIEW_CODE && phone === REVIEW_PHONE);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sameText = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class AuthError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ---------- 手机号 ----------
export function normalizePhone(input) {
  const p = String(input || '').replace(/[\s-]/g, '').replace(/^(\+?86)/, '');
  if (!/^1[3-9]\d{9}$/.test(p)) throw new AuthError('请输入正确的 11 位手机号');
  return p;
}
// 个人安装（PB_LOGIN=link）不用手机号：账号由安装脚本在电脑上开，用二维码或配对码登录。
// 这类账号的 phone 列存 local:名字，不是手机号，永远收不了验证码
export const linkOnly = process.env.PB_LOGIN === 'link';
export const OWNER_PHONE = 'local:owner';
export const localPhone = (name) => {
  const t = String(name || '').trim();
  if (!/^[\p{L}\p{N}_-]{1,12}$/u.test(t)) throw new AuthError('名字要 1 到 12 个字，只能用文字、数字、- 和 _');
  return `local:${t}`;
};
export const maskPhone = (p) => (p === OWNER_PHONE ? '本机主人' : p.startsWith('local:') ? p.slice(6) : `${p.slice(0, 3)}****${p.slice(-4)}`);

// ---------- 用户 ----------
const newMcpKey = () => `pbk_${crypto.randomBytes(24).toString('base64url')}`;
const n = (v) => (v == null ? null : Number(v));
const toUser = (r) => (r ? {
  uid: r.uid, phone: r.phone, mcpKey: r.mcp_key, status: r.status,
  plan: r.plan,                 // free | member，见 plans.js
  planExpiresAt: n(r.plan_expires_at),
  createdAt: n(r.created_at), agreedAt: n(r.agreed_at), lastLoginAt: n(r.last_login_at),
} : null);

export const getUser = async (uid) => toUser(await one('SELECT * FROM users WHERE uid = ?', [uid]));
export const findUserByPhone = async (phone) => toUser(await one('SELECT * FROM users WHERE phone = ?', [phone]));

export async function findUserByMcpKey(key) {
  if (typeof key !== 'string' || !/^[\w-]{8,64}$/.test(key)) return null;
  return toUser(await one("SELECT * FROM users WHERE mcp_key = ? AND status = 'active'", [key]));
}

export async function createUser(phone, { mcpKey } = {}) {
  const now = Date.now();
  const uid = `u_${crypto.randomBytes(8).toString('hex')}`;
  await q('INSERT INTO users (uid, phone, mcp_key, status, plan, created_at, agreed_at) VALUES (?, ?, ?, \'active\', \'free\', ?, ?)',
    [uid, phone, mcpKey || newMcpKey(), now, now]);
  return getUser(uid);
}

const COLS = { status: 'status', plan: 'plan', planExpiresAt: 'plan_expires_at', mcpKey: 'mcp_key', lastLoginAt: 'last_login_at' };
async function updateUser(uid, patch) {
  const sets = Object.entries(patch).filter(([k]) => COLS[k]);
  const r = await q(`UPDATE users SET ${sets.map(([k]) => `${COLS[k]} = ?`).join(', ')} WHERE uid = ?`, [...sets.map(([, v]) => v), uid]);
  if (!r.affectedRows) throw new AuthError('用户不存在', 404);
  return getUser(uid);
}

export const rotateMcpKey = async (uid) => (await updateUser(uid, { mcpKey: newMcpKey() })).mcpKey;

// ---------- 管理操作（管理脚本 / 管理后台 / 支付回调用） ----------
export const listUsers = async () => (await q('SELECT * FROM users ORDER BY created_at')).map(toUser);

export function setPlan(uid, plan, expiresAt = null) {
  if (!['free', 'member'].includes(plan)) throw new AuthError(`未知套餐 ${plan}`);
  return updateUser(uid, { plan, planExpiresAt: plan === 'member' ? expiresAt : null });
}

// 停用后登录、会话、MCP 密钥全部失效；数据保留，可以恢复
export function setStatus(uid, status) {
  if (!['active', 'disabled'].includes(status)) throw new AuthError(`未知状态 ${status}`);
  return updateUser(uid, { status });
}

export async function deleteUser(uid) {
  await q('DELETE FROM sessions WHERE uid = ?', [uid]);
  await q('DELETE FROM login_links WHERE uid = ?', [uid]);
  await q('DELETE FROM users WHERE uid = ?', [uid]);
}

// ---------- 会话 ----------
export async function createSession(uid) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q('INSERT INTO sessions (token_hash, uid, exp) VALUES (?, ?, ?)', [sha256(token), uid, Date.now() + SESSION_TTL]);
  await updateUser(uid, { lastLoginAt: Date.now() });
  return token;
}

export async function userFromSession(token) {
  if (typeof token !== 'string' || !token || token.length > 100) return null;
  const hash = sha256(token);
  const now = Date.now();
  const r = await one("SELECT u.*, s.exp AS session_exp FROM sessions s JOIN users u ON u.uid = s.uid WHERE s.token_hash = ? AND s.exp > ? AND u.status = 'active'", [hash, now]);
  // 常用就续期：剩不到一半有效期时延长到满 30 天，一个月内用过就不会被登出
  if (r && Number(r.session_exp) - now < SESSION_TTL / 2) {
    await q('UPDATE sessions SET exp = ? WHERE token_hash = ?', [now + SESSION_TTL, hash]).catch(() => {});
  }
  return toUser(r);
}

export async function deleteSession(token) {
  await q('DELETE FROM sessions WHERE token_hash = ?', [sha256(String(token))]);
}

// ---------- 二维码（一次性登录链接）和配对码 ----------
const LINK_TTL = 15 * 60 * 1000;
const LINK_PER_HOUR = 300; // 全部来源加起来，8 位配对码猜不过来
// short：8 位数字，给不方便扫码的地方手输
export async function createLoginLink(uid, { short = false } = {}) {
  const token = short ? String(crypto.randomInt(0, 1e8)).padStart(8, '0') : crypto.randomBytes(32).toString('base64url');
  await q('DELETE FROM login_links WHERE exp < ?', [Date.now()]);
  await q('INSERT INTO login_links (token_hash, uid, exp) VALUES (?, ?, ?)', [sha256(token), uid, Date.now() + LINK_TTL]);
  return token;
}

// 用一次就作废：同时来两个请求也只有删到那一行的能登录
export async function verifyLoginLink(token, ip) {
  ipLimit('verify', ip, VERIFY_PER_IP_HOUR);
  ipLimit('link', 'all', LINK_PER_HOUR);
  const bad = new AuthError('二维码或配对码不对，或者已经失效，请在电脑上重新生成');
  if (typeof token !== 'string' || !/^([\w-]{43}|\d{8})$/.test(token)) throw bad;
  const hash = sha256(token);
  const row = await one('SELECT uid FROM login_links WHERE token_hash = ? AND exp > ?', [hash, Date.now()]);
  if (!row || !(await q('DELETE FROM login_links WHERE token_hash = ?', [hash])).affectedRows) throw bad;
  const user = await getUser(row.uid);
  if (!user || user.status !== 'active') throw new AuthError('该账号已停用', 403);
  return { user, isNew: !user.lastLoginAt };
}

// ---------- 验证码 ----------
const codes = new Map();      // phone -> { hash, exp, tries, sentAt }
const phoneDaily = new Map(); // phone -> { day, count }
const ipHits = new Map();     // `${kind}:${ip}` -> [时间戳]

function ipLimit(kind, ip, max) {
  const key = `${kind}:${ip}`;
  const now = Date.now();
  const hits = (ipHits.get(key) || []).filter((t) => now - t < 3600 * 1000);
  if (hits.length >= max) throw new AuthError('操作太频繁，请一小时后再试', 429);
  hits.push(now);
  ipHits.set(key, hits);
}

const noPhone = () => { if (linkOnly) throw new AuthError('这里不用手机号登录，请扫电脑上的二维码或输入配对码', 403); };
export async function requestCode(phoneInput, ip) {
  noPhone();
  const phone = normalizePhone(phoneInput);
  if (isReview(phone)) return; // 审核账号用固定验证码，不发短信、不占额度
  const now = Date.now();
  const prev = codes.get(phone);
  if (prev && now - prev.sentAt < CODE_RESEND) throw new AuthError(`请 ${Math.ceil((CODE_RESEND - (now - prev.sentAt)) / 1000)} 秒后再获取`, 429);
  const day = new Date().toLocaleDateString('sv');
  const daily = phoneDaily.get(phone);
  const count = daily?.day === day ? daily.count : 0;
  if (count >= CODE_PER_PHONE_DAY) throw new AuthError('该手机号今天获取验证码次数已达上限', 429);
  ipLimit('send', ip, CODE_PER_IP_HOUR);

  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  // 先记账再发：同时来的几个请求只有第一个能发出去
  codes.set(phone, { hash: sha256(`${phone}:${code}`), exp: now + CODE_TTL, tries: 0, sentAt: now });
  phoneDaily.set(phone, { day, count: count + 1 });
  try { await sendCode(phone, code); } catch (e) { codes.delete(phone); throw e; }
}

// 验证成功返回用户（新手机号自动注册），失败抛错
export async function verifyCode(phoneInput, code, ip, { agreed } = {}) {
  noPhone();
  const phone = normalizePhone(phoneInput);
  ipLimit('verify', ip, VERIFY_PER_IP_HOUR);
  const existing = await findUserByPhone(phone);
  // 新用户没勾选协议时先拦下，不消耗验证码
  if (!existing && !agreed) throw new AuthError('请先阅读并同意用户协议和隐私政策');
  if (isReview(phone)) {
    if (!sameText(sha256(String(code)), sha256(REVIEW_CODE))) throw new AuthError('验证码不正确');
    if (existing) {
      if (existing.status !== 'active') throw new AuthError('该账号已停用', 403);
      return { user: existing, isNew: false };
    }
    return { user: await createUser(phone), isNew: true };
  }
  const entry = codes.get(phone);
  if (!entry || entry.exp < Date.now()) throw new AuthError('验证码已过期，请重新获取');
  if (entry.tries >= CODE_MAX_TRIES) { codes.delete(phone); throw new AuthError('错误次数过多，请重新获取验证码'); }
  entry.tries += 1;
  if (!/^\d{6}$/.test(String(code)) || !sameText(entry.hash, sha256(`${phone}:${code}`))) throw new AuthError('验证码不正确');
  codes.delete(phone);

  if (existing) {
    if (existing.status !== 'active') throw new AuthError('该账号已停用', 403);
    return { user: existing, isNew: false };
  }
  return { user: await createUser(phone), isNew: true };
}

// 定期清理过期验证码和频率记录，避免内存一直增长
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
  for (const [k, v] of ipHits) if (!v.some((t) => now - t < 3600 * 1000)) ipHits.delete(k);
  q('DELETE FROM sessions WHERE exp < ?', [now]).catch(() => {});
}, 10 * 60 * 1000).unref();
