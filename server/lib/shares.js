// 链接分享：把某个小应用的某一版做成不可变快照，生成 /s/<id> 链接，别人（包括微信里）打开就能用。
//   - 分享的是快照：作者之后再改小应用，分享出去的内容不变，需要作者「更新分享」并重新审核
//   - 别人看到的数据只存在他自己的浏览器 / 自己的掌盒里，和作者互不相通
//   - 「收藏」= 复制一份到自己的掌盒，之后就是自己的小应用
// 存储：shares（快照 + 状态 + 统计）、share_favorites（谁收藏过）、reports（举报）
import crypto from 'node:crypto';
import { q, one, parse } from './db.js';
import { reviewApp } from './moderation.js';

// 审核策略：auto = 本地规则通过就直接上线；manual = 每次分享都要管理员人工通过
const REVIEW_MODE = process.env.PB_SHARE_REVIEW === 'manual' ? 'manual' : 'auto';
// 同一个分享被多少个不同的人举报后自动下线、转人工复核
const AUTO_HIDE_REPORTS = 3;

export const validShareId = (id) => typeof id === 'string' && /^[a-z0-9]{10}$/.test(id);
const newId = () => {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
};

const COLS = 'id, owner_uid, app_id, version, name, icon, description, status, review, views, favorites, created_at, updated_at';
const toShare = (r) => (r ? {
  id: r.id, ownerUid: r.owner_uid, appId: r.app_id, version: r.version,
  name: r.name, icon: r.icon, description: r.description,
  // pending 待审核 | approved 已上线 | rejected 审核不通过 | withdrawn 作者撤回 | banned 管理员下架（不能再用同一链接）
  status: r.status,
  review: parse(r.review, null),
  stats: { views: r.views, favorites: r.favorites },
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
} : null);

export async function get(id) {
  if (!validShareId(id)) return null;
  return toShare(await one(`SELECT ${COLS} FROM shares WHERE id = ?`, [id]));
}
export async function getHtml(id) {
  return (await one('SELECT html FROM shares WHERE id = ?', [id]))?.html ?? null;
}

export async function list({ status } = {}) {
  const rows = status
    ? await q(`SELECT ${COLS} FROM shares WHERE status = ? ORDER BY updated_at DESC LIMIT 500`, [status])
    : await q(`SELECT ${COLS} FROM shares ORDER BY updated_at DESC LIMIT 500`);
  return rows.map(toShare);
}
export const countByStatus = async (status) => Number((await one('SELECT COUNT(*) AS n FROM shares WHERE status = ?', [status])).n);

// 能被别人看到：已通过、没有被作者撤回或管理员下架
export const isLive = (s) => !!s && s.status === 'approved';

// 公开给分享页的信息（不含作者账号）
export function publicInfo(s) {
  return {
    id: s.id, name: s.name, icon: s.icon, description: s.description, version: s.version,
    status: s.status, createdAt: s.createdAt, updatedAt: s.updatedAt,
    stats: { views: s.stats.views, favorites: s.stats.favorites },
    aiGenerated: true,
  };
}

// 创建或更新某个小应用的分享（作者操作）。返回分享记录；审核直接拒绝时抛错。
export async function publish(ownerUid, ownerStore, appId) {
  const app = await ownerStore.getApp(appId);
  if (!app) throw new Error('小应用不存在');
  if (app.meta.blocked) throw new Error(`该小应用已被下架，不能分享：${app.meta.blocked.reason}`);
  const result = await reviewApp({ name: app.meta.name, description: app.meta.description, html: app.html });
  if (result.level === 'block') {
    const err = new Error(`内容未通过审核：${result.reasons.join('；')}`);
    err.status = 422;
    throw err;
  }
  const prev = app.meta.shareId ? await get(app.meta.shareId) : null;
  const reuse = prev && prev.ownerUid === ownerUid && prev.appId === appId && prev.status !== 'banned';
  const id = reuse ? prev.id : newId();
  const now = Date.now();
  // 被举报下线、驳回或永久下架过的，作者重新分享也要管理员通过，不能自动上线
  const hold = !!prev?.review?.hold;
  const status = hold || result.level === 'review' || REVIEW_MODE === 'manual' ? 'pending' : 'approved';
  const review = JSON.stringify({ level: result.level, reasons: result.reasons, provider: result.provider, at: now, by: status === 'approved' ? 'auto' : null, ...(hold ? { hold } : {}) });
  if (reuse) {
    await q('UPDATE shares SET version = ?, name = ?, icon = ?, description = ?, html = ?, status = ?, review = ?, updated_at = ? WHERE id = ?',
      [app.meta.version, app.meta.name, app.meta.icon, app.meta.description || '', app.html, status, review, now, id]);
  } else {
    await q('INSERT INTO shares (id, owner_uid, app_id, version, name, icon, description, html, status, review, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, ownerUid, appId, app.meta.version, app.meta.name, app.meta.icon, app.meta.description || '', app.html, status, review, now, now]);
  }
  await ownerStore.setShare(appId, { visibility: 'link', shareId: id, reviewStatus: status === 'approved' ? 'approved' : 'pending' });
  return get(id);
}

// 作者撤回分享：链接立刻失效；以后再分享会沿用同一个链接
export async function withdraw(ownerUid, ownerStore, appId) {
  const app = await ownerStore.getApp(appId);
  if (!app) throw new Error('小应用不存在');
  if (app.meta.shareId) await q("UPDATE shares SET status = 'withdrawn', updated_at = ? WHERE id = ? AND owner_uid = ? AND status <> 'banned'", [Date.now(), app.meta.shareId, ownerUid]);
  await ownerStore.setShare(appId, { visibility: 'private', reviewStatus: 'none' });
  return true;
}

// 作者删除小应用时分享失效；注销账号时分享连同快照一起删除
export async function removeByOwner(ownerUid, appId) {
  if (appId) {
    await q("UPDATE shares SET status = 'withdrawn', updated_at = ? WHERE owner_uid = ? AND app_id = ? AND status <> 'banned'", [Date.now(), ownerUid, appId]);
  } else {
    await q('DELETE FROM share_favorites WHERE share_id IN (SELECT id FROM shares WHERE owner_uid = ?)', [ownerUid]);
    await q('DELETE FROM shares WHERE owner_uid = ?', [ownerUid]);
  }
}

// 浏览量：同一个人（登录用户 uid 或 IP）每天只算一次，防止刷量
const viewed = { day: '', set: new Set() };
export async function recordView(id, viewerKey) {
  const day = new Date().toISOString().slice(0, 10);
  if (viewed.day !== day) { viewed.day = day; viewed.set.clear(); }
  const k = `${id}|${viewerKey}`;
  if (viewed.set.has(k)) return;
  viewed.set.add(k);
  await q('UPDATE shares SET views = views + 1 WHERE id = ?', [id]);
}

// 收藏 = 复制一份到自己的掌盒。已经收藏过的返回原来那份，不重复复制，也不重复计数。
export async function fork(id, viewerUid, viewerStore) {
  const s = await get(id);
  if (!isLive(s)) throw new Error('这个分享已失效');
  const existing = (await viewerStore.listApps()).find((a) => a.forkedFrom === id);
  if (existing) return { app: existing, already: true };
  if (s.ownerUid === viewerUid) throw new Error('这是你自己分享的小应用');
  const app = await viewerStore.saveApp({ name: s.name, icon: s.icon, description: s.description, html: await getHtml(id), forkedFrom: id });
  const r = await q('INSERT IGNORE INTO share_favorites (share_id, uid, at) VALUES (?, ?, ?)', [id, viewerUid, Date.now()]);
  if (r.affectedRows) await q('UPDATE shares SET favorites = favorites + 1 WHERE id = ?', [id]);
  return { app, already: false };
}

// ---------- 举报 ----------
export const REPORT_REASONS = ['违法违规', '色情低俗', '诈骗 / 钓鱼', '侵权', '恶意代码', '其他'];
const toReport = (r) => ({ id: r.id, shareId: r.share_id, reason: r.reason, detail: r.detail, reporter: r.reporter, at: Number(r.at), status: r.status, note: r.note, resolvedAt: r.resolved_at == null ? undefined : Number(r.resolved_at) });

export async function report(id, { reason, detail, reporter }) {
  const s = await get(id);
  if (!s) throw new Error('分享不存在');
  if (!REPORT_REASONS.includes(reason)) throw new Error('请选择举报原因');
  // 同一个人对同一个分享只记一次未处理的举报
  if (await one("SELECT 1 AS x FROM reports WHERE share_id = ? AND reporter = ? AND status = 'open'", [id, reporter])) return { ok: true, duplicate: true };
  await q('INSERT INTO reports (id, share_id, reason, detail, reporter, at) VALUES (?, ?, ?, ?, ?, ?)',
    [`rp_${crypto.randomBytes(5).toString('hex')}`, id, reason, String(detail || '').slice(0, 300), reporter, Date.now()]);
  const { n } = await one("SELECT COUNT(DISTINCT reporter) AS n FROM reports WHERE share_id = ? AND status = 'open'", [id]);
  if (isLive(s) && n >= AUTO_HIDE_REPORTS) {
    const review = { ...(s.review || {}), reasons: [...(s.review?.reasons || []), `被 ${n} 人举报，自动下线待复核`], by: null, hold: true };
    await q("UPDATE shares SET status = 'pending', review = ? WHERE id = ?", [JSON.stringify(review), id]);
  }
  return { ok: true };
}

export async function listReports({ status, shareId } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('status = ?'); args.push(status); }
  if (shareId) { where.push('share_id = ?'); args.push(shareId); }
  return (await q(`SELECT * FROM reports ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC LIMIT 300`, args)).map(toReport);
}
export const countOpenReports = async () => Number((await one("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'")).n);

export async function resolveReports(shareId, note) {
  const r = await q("UPDATE reports SET status = 'resolved', note = ?, resolved_at = ? WHERE share_id = ? AND status = 'open'", [String(note).slice(0, 400), Date.now(), shareId]);
  return r.affectedRows;
}

// 管理员审核：approve 通过 / reject 不通过（作者可修改后重新分享）/ ban 永久下架此链接
export async function moderate(id, action, reason, ownerStoreOf) {
  const s = await get(id);
  if (!s) throw new Error('分享不存在');
  const status = { approve: 'approved', reject: 'rejected', ban: 'banned' }[action];
  if (!status) throw new Error('未知操作');
  const review = { ...(s.review || {}), by: 'admin', at: Date.now(), note: reason || '', hold: status !== 'approved' };
  await q('UPDATE shares SET status = ?, review = ?, updated_at = ? WHERE id = ?', [status, JSON.stringify(review), Date.now(), id]);
  try {
    await ownerStoreOf(s.ownerUid).setShare(s.appId, { reviewStatus: { approved: 'approved', rejected: 'rejected', banned: 'rejected' }[status], ...(status === 'approved' ? {} : { visibility: 'private' }) });
  } catch { /* 作者的小应用可能已删除 */ }
  await resolveReports(id, `${action}${reason ? `：${reason}` : ''}`);
  return get(id);
}

// 注销账号时：把他的收藏记录清掉（不影响分享的收藏计数）
export const forgetFavorites = (uid) => q('DELETE FROM share_favorites WHERE uid = ?', [uid]);

