// 「对 Agent 说」：用户在手机上提的需求，交给电脑上的 Agent（helper）或云端 AI（builtin）去做。
// 存 requests 表，每个用户保留最近 100 条。
import crypto from 'node:crypto';
import { q, one, parse } from './db.js';

const MAX = 100;
export const STATUS = ['queued', 'received', 'working', 'done', 'failed', 'cancelled'];
const OPEN = new Set(['queued', 'received', 'working']);

const toReq = (r) => ({
  id: r.id, text: r.text, executor: r.executor, status: r.status,
  createdAt: Number(r.created_at), updatedAt: r.updated_at == null ? undefined : Number(r.updated_at),
  updates: parse(r.updates, []), appId: r.app_id,
});

export const list = async (uid) => (await q('SELECT * FROM requests WHERE uid = ? ORDER BY created_at DESC, id LIMIT ?', [uid, MAX])).map(toReq);
// 只有交给电脑助手的需求才推给电脑；云端 AI（builtin）的由服务器自己处理
export const pending = async (uid) => (await q("SELECT * FROM requests WHERE uid = ? AND status = 'queued' AND executor = 'helper' ORDER BY created_at DESC", [uid])).map(toReq);
export const get = async (uid, id) => { const r = await one('SELECT * FROM requests WHERE uid = ? AND id = ?', [uid, id]); return r ? toReq(r) : null; };

export async function create(uid, text, executor = 'helper') {
  const t = String(text || '').trim();
  if (!t) throw new Error('说点什么吧');
  if (t.length > 1000) throw new Error('需求太长了，请控制在 1000 字以内');
  if (!['helper', 'builtin'].includes(executor)) throw new Error('未知的执行方式');
  const { n } = await one("SELECT COUNT(*) AS n FROM requests WHERE uid = ? AND status IN ('queued', 'received', 'working')", [uid]);
  if (n >= 5) throw new Error('还有 5 个需求没做完，请等一等再提');
  const r = { id: `r_${crypto.randomBytes(5).toString('hex')}`, text: t, executor, status: 'queued', createdAt: Date.now(), updates: [], appId: null };
  await q('INSERT INTO requests (id, uid, text, executor, status, updates, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [r.id, uid, t, executor, r.status, '[]', r.createdAt]);
  // 超出 100 条的旧记录删掉
  const old = await one('SELECT created_at FROM requests WHERE uid = ? ORDER BY created_at DESC LIMIT 1 OFFSET ?', [uid, MAX]);
  if (old) await q('DELETE FROM requests WHERE uid = ? AND created_at <= ?', [uid, old.created_at]);
  return r;
}

// 更新状态、追加一条进度说明；已结束（完成 / 失败 / 取消）的需求不再变化
export async function update(uid, id, { status, text, appId } = {}) {
  const r = await get(uid, id);
  if (!r) throw new Error(`找不到需求 ${id}`);
  if (!OPEN.has(r.status)) throw new Error('这个需求已经结束了');
  if (status) {
    if (!STATUS.includes(status)) throw new Error(`未知状态 ${status}`);
    r.status = status;
  }
  if (text) r.updates.push({ at: Date.now(), text: String(text).slice(0, 500) });
  if (appId) r.appId = appId;
  r.updatedAt = Date.now();
  await q('UPDATE requests SET status = ?, updates = ?, app_id = ?, updated_at = ? WHERE uid = ? AND id = ?', [r.status, JSON.stringify(r.updates), r.appId, r.updatedAt, uid, id]);
  return r;
}

// 服务重启后找出没做完的云端需求
export const openBuiltin = async () => (await q("SELECT uid, id FROM requests WHERE executor = 'builtin' AND status IN ('queued', 'received', 'working')"));
