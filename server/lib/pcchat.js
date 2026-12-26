// 「电脑 Claude」：手机上使用用户自己电脑里的 Claude Code。
// 手机和电脑端到端加密（见 helper/e2e.js），服务器只转发和保存密文：
//   text  = 手机发出的指令密文（聊天 / 开新对话 / 切换对话，服务器分不出是哪种），聊天里的图片只带缩略图
//   files = 随消息发的原图密文（可选），单独存放：聊天列表不带它，电脑处理时取一次
//   reply = 电脑回传的结果密文（回复、步骤、待确认的操作、当前对话）
// 服务器只看得到明文的状态（排队 / 处理中 / 完成 / 失败 / 已停止）和服务器自己产生的错误。每个用户保留最近 200 轮。
import { q, one } from './db.js';

export const APP_ID = 'pc-claude'; // 系统内置的小应用，只有它能用 pb.pc.*（见 public/app.js）
const KEEP = 200;
const MAX_IN = 256 * 1024;
const MAX_FILES = 40 * 1024 * 1024; // 最多 20 张压缩后的图片
const MAX_OUT = 512 * 1024;
const OPEN = ['queued', 'working'];
export const validId = (id) => typeof id === 'string' && /^p_[a-f0-9]{10}$/.test(id);
const validData = (d, max) => typeof d === 'string' && d.length <= max && /^[A-Za-z0-9+/=]+$/.test(d);

const COLS = 'id, uid, kind, text, files IS NOT NULL AS has_files, reply, status, error, created_at, updated_at';
const toTurn = (r) => ({
  id: r.id, data: r.text, hasFiles: !!r.has_files, result: r.reply || null, status: r.status,
  error: r.error || null, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
});

// 只取加密版的记录（早期的明文记录不再显示）
export const list = async (uid, limit = 60) =>
  (await q(`SELECT ${COLS} FROM pc_turns WHERE uid = ? AND kind = 'e2e' ORDER BY created_at DESC, id DESC LIMIT ?`, [uid, limit])).reverse().map(toTurn);
// 还没交给电脑的（电脑助手离线期间发的），按发送顺序
export const pending = async (uid) => (await q(`SELECT ${COLS} FROM pc_turns WHERE uid = ? AND kind = 'e2e' AND status = 'queued' ORDER BY created_at, id`, [uid])).map(toTurn);
export const get = async (uid, id) => { const r = await one(`SELECT ${COLS} FROM pc_turns WHERE uid = ? AND id = ?`, [uid, id]); return r ? toTurn(r) : null; };

// id 由手机生成（密文绑定了这个 id，服务器换 id 重放会解密失败）
// 原图密文：只给电脑助手取
export const getFiles = async (uid, id) => (await one('SELECT files FROM pc_turns WHERE uid = ? AND id = ?', [uid, id]))?.files ?? null;

export async function create(uid, { id, data, files }) {
  if (!validId(id)) throw new Error('消息 id 不对');
  if (!validData(data, MAX_IN)) throw new Error('消息格式不对或太长');
  if (files != null && !validData(files, MAX_FILES)) throw new Error('图片太大了，请少发几张');
  const { n } = await one(`SELECT COUNT(*) AS n FROM pc_turns WHERE uid = ? AND status IN ('queued', 'working')`, [uid]);
  if (n >= 5) throw new Error('电脑上还有 5 条消息没处理完，请等一等');
  if (await one('SELECT id FROM pc_turns WHERE id = ?', [id])) throw new Error('消息 id 重复');
  const now = Date.now();
  await q("INSERT INTO pc_turns (id, uid, kind, text, files, steps, status, created_at, updated_at) VALUES (?, ?, 'e2e', ?, ?, '[]', 'queued', ?, ?)", [id, uid, data, files ?? null, now, now]);
  const old = await q('SELECT id FROM pc_turns WHERE uid = ? ORDER BY created_at DESC, id DESC LIMIT 1000 OFFSET ?', [uid, KEEP]);
  if (old.length) await q('DELETE FROM pc_turns WHERE uid = ? AND id IN (?)', [uid, old.map((r) => r.id)]);
  return get(uid, id);
}

// 电脑助手开始处理前认领：排队中 → 处理中，返回是否认领成功
export async function claim(uid, id) {
  const r = await q(`UPDATE pc_turns SET status = 'working', updated_at = ? WHERE uid = ? AND id = ? AND status = 'queued'`, [Date.now(), uid, id]);
  return r.affectedRows === 1;
}

// 电脑助手回传进度。已结束（done / failed / cancelled）的不再改，防止迟到的回传覆盖取消。
export async function update(uid, id, { status, data, error }) {
  const cur = await get(uid, id);
  if (!cur) throw Object.assign(new Error('消息不存在'), { status: 404 });
  if (!OPEN.includes(cur.status)) return cur;
  if (status && !['working', 'done', 'failed'].includes(status)) throw new Error('状态不对');
  if (data != null && !validData(data, MAX_OUT)) throw new Error('回传内容格式不对或太长');
  await q('UPDATE pc_turns SET status = ?, reply = ?, error = ?, updated_at = ? WHERE uid = ? AND id = ?',
    [status || cur.status, data ?? cur.result, error == null ? cur.error : String(error).slice(0, 400), Date.now(), uid, id]);
  return get(uid, id);
}

export async function cancel(uid, id) {
  await q(`UPDATE pc_turns SET status = 'cancelled', updated_at = ? WHERE uid = ? AND id = ? AND status IN ('queued', 'working')`, [Date.now(), uid, id]);
  return get(uid, id);
}

// 电脑助手全部断开：正在做的那轮做不完了，标成失败（排队的留着，等电脑助手重新连上再做）
export async function failWorking(uid, message) {
  const rows = await q(`SELECT id FROM pc_turns WHERE uid = ? AND status = 'working'`, [uid]);
  for (const r of rows) await q(`UPDATE pc_turns SET status = 'failed', error = ?, updated_at = ? WHERE uid = ? AND id = ?`, [message, Date.now(), uid, r.id]);
  return Promise.all(rows.map((r) => get(uid, r.id)));
}

// 内置小应用的页面
export const appHtmlFile = 'samples/pc-claude.html';
