// 数据存储：小应用、小应用数据、消息、桌面排列都在数据库里，按用户隔离（每条记录都带 uid）。
// 业务代码只通过 forUser(uid) 返回的对象读写自己的数据；以后换数据库 / 把 HTML 挪到对象存储只改这一层。
// data/ 目录现在只放文件类的东西：安装包和界面包（downloads/）、版本信息、敏感词表。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { q, one, tx } from './db.js';

export const ROOT = path.resolve(process.env.POCKETBOX_DATA || 'data');
fs.mkdirSync(ROOT, { recursive: true });

const MAX_HTML = 2 * 1024 * 1024;
const MAX_INBOX = 200;
// 每个小应用保留最近多少个历史版本（用于回滚、分享快照、按版本审核）
const MAX_VERSIONS = 20;
// 没传套餐额度时的兜底值（管理脚本、迁移等场景）
const DEFAULT_LIMITS = { maxApps: 100, maxKvBytes: 1024 * 1024 };

export const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

// 先写临时文件再改名，进程中途崩溃也不会留下写了一半的 JSON
export function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function validId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);
}

function assertId(id) {
  if (!validId(id)) throw new Error(`无效的小应用 id：${id}（只能用小写字母、数字和短横线，最长 40 位）`);
}
// 系统内置的小应用 id：只有服务器自己能写（system: true），Agent 发布、回滚都不能覆盖，
// 因为前端只给这个 id 开放连接电脑 Claude 的能力
export const SYSTEM_IDS = new Set(['pc-claude']);

export const validUid = (uid) => typeof uid === 'string' && /^u_[a-f0-9]{16}$/.test(uid);
function assertUid(uid) {
  if (!validUid(uid)) throw new Error('无效的用户');
}

// 注销账号：删掉这个用户的全部数据
export async function deleteUserData(uid) {
  assertUid(uid);
  await tx(async (c) => {
    for (const t of ['apps', 'app_versions', 'app_kv', 'layouts', 'inbox', 'requests', 'pc_turns']) await c.q(`DELETE FROM ${t} WHERE uid = ?`, [uid]);
  });
}

// 数据库行 → 以前 meta.json 的格式（接口返回给 App 的字段保持不变）
export const appMeta = (r) => ({
  id: r.id,
  name: r.name,
  icon: r.icon,
  description: r.description,
  version: r.version,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
  authorUid: r.uid,
  visibility: r.visibility,          // private | link | public
  shareId: r.share_id,               // 链接分享 id
  reviewStatus: r.review_status,     // none | pending | approved | rejected
  stats: { opens: r.opens, favorites: r.favorites, lastOpenedAt: r.last_opened_at == null ? null : Number(r.last_opened_at) },
  // 被管理员下架后，用户自己重新发布也不会解除
  blocked: r.blocked_at == null ? null : { at: Number(r.blocked_at), reason: r.blocked_reason },
  // 从别人分享的小应用「收藏」过来的，记下来源分享 id
  forkedFrom: r.forked_from,
});
const META_COLS = 'uid, id, name, icon, description, version, created_at, updated_at, visibility, share_id, review_status, opens, favorites, last_opened_at, blocked_at, blocked_reason, forked_from';

// 返回只能读写这个用户自己数据的存储对象（方法都是异步的）
export function forUser(uid, limits = DEFAULT_LIMITS) {
  assertUid(uid);

  const store = {
    isEmpty: async () => !(await one('SELECT 1 AS x FROM apps WHERE uid = ? LIMIT 1', [uid])),

    async listApps() {
      return (await q(`SELECT ${META_COLS} FROM apps WHERE uid = ? ORDER BY updated_at DESC`, [uid])).map(appMeta);
    },

    async getApp(id) {
      assertId(id);
      const r = await one(`SELECT ${META_COLS}, html FROM apps WHERE uid = ? AND id = ?`, [uid, id]);
      return r ? { meta: appMeta(r), html: r.html } : null;
    },

    async saveApp({ id, name, icon, description, html, forkedFrom }, { system = false } = {}) {
      if (!html || typeof html !== 'string') throw new Error('html 不能为空');
      if (Buffer.byteLength(html) > MAX_HTML) throw new Error('html 超过 2MB 上限');
      const appId = id || crypto.randomBytes(4).toString('hex');
      assertId(appId);
      if (SYSTEM_IDS.has(appId) && !system) throw new Error(`${appId} 是系统内置的小应用，不能修改，请换一个 id`);
      return tx(async (c) => {
        const prev = await c.one(`SELECT ${META_COLS} FROM apps WHERE uid = ? AND id = ? FOR UPDATE`, [uid, appId]);
        if (!prev) {
          const { n } = await c.one('SELECT COUNT(*) AS n FROM apps WHERE uid = ?', [uid]);
          if (n >= limits.maxApps && !system) throw new Error(`当前套餐最多 ${limits.maxApps} 个小应用，可删除不用的小应用或开通会员`);
        }
        const now = Date.now();
        const row = {
          ...(prev || { visibility: 'private', share_id: null, review_status: 'none', opens: 0, favorites: 0, last_opened_at: null, blocked_at: null, blocked_reason: null, forked_from: null, created_at: now }),
          uid,
          id: appId,
          name: String(name || prev?.name || '未命名小应用').slice(0, 40),
          icon: String(icon || prev?.icon || '✨').slice(0, 16),
          description: String(description ?? prev?.description ?? '').slice(0, 400),
          version: (prev?.version || 0) + 1,
          updated_at: now,
          forked_from: forkedFrom || prev?.forked_from || null,
        };
        if (prev) {
          await c.q('UPDATE apps SET name = ?, icon = ?, description = ?, version = ?, html = ?, updated_at = ?, forked_from = ? WHERE uid = ? AND id = ?',
            [row.name, row.icon, row.description, row.version, html, now, row.forked_from, uid, appId]);
        } else {
          await c.q('INSERT INTO apps (uid, id, name, icon, description, version, html, created_at, updated_at, forked_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [uid, appId, row.name, row.icon, row.description, row.version, html, now, now, row.forked_from]);
        }
        // 每个版本存一份不可变快照，只保留最近 MAX_VERSIONS 个
        await c.q('INSERT INTO app_versions (uid, app_id, version, html, created_at) VALUES (?, ?, ?, ?, ?)', [uid, appId, row.version, html, now]);
        await c.q('DELETE FROM app_versions WHERE uid = ? AND app_id = ? AND version <= ?', [uid, appId, row.version - MAX_VERSIONS]);
        return appMeta(row);
      });
    },

    // 历史版本：[{ version, at, bytes }]，新的在前
    async listVersions(id) {
      assertId(id);
      if (!(await one('SELECT 1 AS x FROM apps WHERE uid = ? AND id = ?', [uid, id]))) return null;
      return (await q('SELECT version, created_at, LENGTH(html) AS bytes FROM app_versions WHERE uid = ? AND app_id = ? ORDER BY version DESC', [uid, id]))
        .map((v) => ({ version: v.version, at: Number(v.created_at), bytes: Number(v.bytes) }));
    },

    async getVersionHtml(id, version) {
      assertId(id);
      const r = await one('SELECT html FROM app_versions WHERE uid = ? AND app_id = ? AND version = ?', [uid, id, Number(version) || 0]);
      return r ? r.html : null;
    },

    // 回滚：把某个历史版本的内容另存为一个新版本（历史不会被改写）
    async restoreVersion(id, version) {
      const html = await store.getVersionHtml(id, version);
      if (html == null) throw new Error('该版本不存在或已过期');
      return store.saveApp({ id, html });
    },

    async deleteApp(id) {
      assertId(id);
      return tx(async (c) => {
        const r = await c.q('DELETE FROM apps WHERE uid = ? AND id = ?', [uid, id]);
        await c.q('DELETE FROM app_versions WHERE uid = ? AND app_id = ?', [uid, id]);
        await c.q('DELETE FROM app_kv WHERE uid = ? AND app_id = ?', [uid, id]);
        return r.affectedRows > 0;
      });
    },

    async kvAll(id) {
      assertId(id);
      const r = await one('SELECT data FROM app_kv WHERE uid = ? AND app_id = ?', [uid, id]);
      try { return r ? JSON.parse(r.data) : {}; } catch { return {}; }
    },

    async kvSet(id, key, value) {
      assertId(id);
      if (typeof key !== 'string' || !key) throw new Error('key 不能为空');
      return tx(async (c) => {
        // 小应用不存在就不给存，否则换着 id 写能绕过套餐的空间上限
        if (!(await c.one('SELECT 1 AS x FROM apps WHERE uid = ? AND id = ?', [uid, id]))) throw new Error('小应用不存在');
        const r = await c.one('SELECT data FROM app_kv WHERE uid = ? AND app_id = ? FOR UPDATE', [uid, id]);
        let data = {};
        try { data = r ? JSON.parse(r.data) : {}; } catch { /* 坏数据当空 */ }
        if (value === undefined) delete data[key];
        else data[key] = value;
        const text = JSON.stringify(data);
        if (Buffer.byteLength(text) > limits.maxKvBytes) throw new Error(`该小应用数据超过 ${Math.round(limits.maxKvBytes / 1024 / 1024)}MB 上限`);
        await c.q('INSERT INTO app_kv (uid, app_id, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = ?', [uid, id, text, text]);
        return data;
      });
    },

    async listMessages() {
      return (await q('SELECT id, title, body, app_id, at, is_read FROM inbox WHERE uid = ? ORDER BY at DESC LIMIT ?', [uid, MAX_INBOX]))
        .map((m) => ({ id: m.id, title: m.title, body: m.body, appId: m.app_id, at: Number(m.at), read: !!m.is_read }));
    },

    async addMessage({ title, body, appId }) {
      const msg = { id: crypto.randomUUID(), title: String(title || '').slice(0, 200), body: String(body || ''), appId: appId || null, at: Date.now(), read: false };
      await q('INSERT INTO inbox (id, uid, title, body, app_id, at) VALUES (?, ?, ?, ?, ?, ?)', [msg.id, uid, msg.title, msg.body, msg.appId, msg.at]);
      // 只保留最近 MAX_INBOX 条
      const old = await one('SELECT at FROM inbox WHERE uid = ? ORDER BY at DESC LIMIT 1 OFFSET ?', [uid, MAX_INBOX]);
      if (old) await q('DELETE FROM inbox WHERE uid = ? AND at <= ?', [uid, old.at]);
      return msg;
    },

    markAllRead: () => q('UPDATE inbox SET is_read = 1 WHERE uid = ? AND is_read = 0', [uid]),

    // 打开次数统计（排名预留）
    async recordOpen(id) {
      assertId(id);
      await q('UPDATE apps SET opens = opens + 1, last_opened_at = ? WHERE uid = ? AND id = ?', [Date.now(), uid, id]);
    },

    // 桌面排列：[{ type: 'app', id } | { type: 'folder', id, name, apps: [id…] }]
    async getLayout() {
      const r = await one('SELECT items FROM layouts WHERE uid = ?', [uid]);
      try { return r ? JSON.parse(r.items) : []; } catch { return []; }
    },
    async setLayout(items) {
      if (!Array.isArray(items) || items.length > 300) throw new Error('排列数据不合法');
      const seen = new Set();
      const clean = [];
      const takeApp = (id) => (validId(id) && !seen.has(id) ? (seen.add(id), true) : false);
      for (const it of items) {
        if (it?.type === 'app' && takeApp(it.id)) clean.push({ type: 'app', id: it.id });
        else if (it?.type === 'folder' && Array.isArray(it.apps)) {
          const apps = it.apps.slice(0, 50).filter(takeApp);
          if (apps.length) clean.push({ type: 'folder', id: /^f_[a-z0-9]{1,16}$/.test(it.id) ? it.id : `f_${crypto.randomBytes(4).toString('hex')}`, name: String(it.name || '文件夹').trim().slice(0, 12) || '文件夹', apps });
        }
      }
      await q('INSERT INTO layouts (uid, items) VALUES (?, ?) ON DUPLICATE KEY UPDATE items = ?', [uid, JSON.stringify(clean), JSON.stringify(clean)]);
      return clean;
    },

    // 下架 / 恢复（管理员操作）：blocked 为 { at, reason } 或 null
    async setBlocked(id, blocked) {
      assertId(id);
      const r = await q('UPDATE apps SET blocked_at = ?, blocked_reason = ? WHERE uid = ? AND id = ?', [blocked?.at ?? null, blocked?.reason ?? null, uid, id]);
      if (!r.affectedRows) throw new Error('小应用不存在');
      return (await store.getApp(id)).meta;
    },

    // 分享状态（由 shares.js 维护）：visibility / shareId / reviewStatus
    async setShare(id, fields) {
      assertId(id);
      const cols = { visibility: 'visibility', shareId: 'share_id', reviewStatus: 'review_status' };
      const sets = Object.entries(fields).filter(([k]) => cols[k]);
      if (!sets.length) return null;
      const r = await q(`UPDATE apps SET ${sets.map(([k]) => `${cols[k]} = ?`).join(', ')} WHERE uid = ? AND id = ?`, [...sets.map(([, v]) => v), uid, id]);
      if (!r.affectedRows) throw new Error('小应用不存在');
      return null;
    },

    // 该用户占用的存储空间（字节，近似值）
    async storageBytes() {
      const r = await one(`SELECT
        (SELECT COALESCE(SUM(LENGTH(html)), 0) FROM apps WHERE uid = ?) +
        (SELECT COALESCE(SUM(LENGTH(html)), 0) FROM app_versions WHERE uid = ?) +
        (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM app_kv WHERE uid = ?) AS n`, [uid, uid, uid]);
      return Number(r.n);
    },
  };
  return store;
}

// 管理后台用：全站小应用数量
export async function countAllApps() {
  return Number((await one('SELECT COUNT(*) AS n FROM apps')).n);
}
