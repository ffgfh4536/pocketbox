// 用量计量：按天、按用户、按项目累计，存 usage_daily 表（day, uid, k → n）。
// 每次直接累加到数据库，服务重启、以后多台机器都不会丢计数。
import { q } from './db.js';

const today = () => new Date().toLocaleDateString('sv');

export async function get(uid) {
  const rows = await q('SELECT k, n FROM usage_daily WHERE day = ? AND uid = ?', [today(), uid]);
  return Object.fromEntries(rows.map((r) => [r.k, Number(r.n)]));
}

export async function add(uid, key, n = 1) {
  await q('INSERT INTO usage_daily (day, uid, k, n) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE n = n + ?', [today(), uid, key, n, n]);
}

// 超出当天额度时抛错；err 由调用方提供，避免和 auth 模块互相依赖
export async function checkFetch(uid, limits, makeError) {
  const c = await get(uid);
  if ((c.fetchCount || 0) >= limits.fetchPerDay) throw makeError('今天的联网次数已用完，明天再试或开通会员');
  if ((c.fetchBytes || 0) >= limits.fetchBytesPerDay) throw makeError('今天的联网流量已用完，明天再试或开通会员');
}

// 某个月的汇总（管理脚本用）：{ uid: { k: n } }
export async function monthSummary(month) {
  const rows = await q('SELECT uid, k, SUM(n) AS n FROM usage_daily WHERE day LIKE ? GROUP BY uid, k', [`${month}%`]);
  const sum = {};
  for (const r of rows) (sum[r.uid] || (sum[r.uid] = {}))[r.k] = Number(r.n);
  return sum;
}
