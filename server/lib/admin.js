// 管理后台接口：只有 PB_ADMIN_PHONES 里的手机号登录后能用。每个操作都写进 admin_log 表备查。
import * as store from './store.js';
import * as auth from './auth.js';
import { q } from './db.js';
import { planOf, PLANS } from './plans.js';
import * as shares from './shares.js';
import * as payments from './payments.js';

const ADMINS = new Set((process.env.PB_ADMIN_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean));

export const isAdmin = (user) => !!user && ADMINS.has(user.phone);

const log = (admin, action, target, detail) => q('INSERT INTO admin_log (at, admin, action, target, detail) VALUES (?, ?, ?, ?, ?)',
  [Date.now(), admin.phone, action, target ?? null, detail ?? null]);

async function readLog(limit = 200) {
  return (await q('SELECT at, admin, action, target, detail FROM admin_log ORDER BY id DESC LIMIT ?', [limit]))
    .map((l) => ({ ...l, at: Number(l.at) }));
}

async function describeUser(u) {
  const s = store.forUser(u.uid);
  const apps = await s.listApps();
  return {
    uid: u.uid, phone: u.phone, status: u.status, plan: planOf(u), planExpiresAt: u.planExpiresAt,
    apps: apps.length, blockedApps: apps.filter((a) => a.blocked).length, storage: await s.storageBytes(),
    createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
  };
}

async function findUser(uid) {
  const u = await auth.getUser(uid);
  if (!u) throw new auth.AuthError('用户不存在', 404);
  return u;
}

// 返回 { status, body }；不认识的路径返回 null
export async function handleAdmin(admin, method, p, query, readBody) {
  if (p === '/api/admin/overview' && method === 'GET') {
    const users = await auth.listUsers();
    const week = Date.now() - 7 * 86400000;
    return { status: 200, body: {
      users: users.length,
      active7d: users.filter((u) => u.lastLoginAt && u.lastLoginAt > week).length,
      members: users.filter((u) => planOf(u) === 'member').length,
      disabled: users.filter((u) => u.status !== 'active').length,
      apps: await store.countAllApps(),
      sharesPending: await shares.countByStatus('pending'),
      reportsOpen: await shares.countOpenReports(),
      ...(await payments.summary()),
    } };
  }

  if (p === '/api/admin/users' && method === 'GET') {
    const kw = (query.get('q') || '').trim();
    const list = (await auth.listUsers()).filter((u) => !kw || u.phone.includes(kw) || u.uid.includes(kw))
      .sort((a, b) => (b.lastLoginAt || b.createdAt) - (a.lastLoginAt || a.createdAt))
      .slice(0, 200);
    return { status: 200, body: await Promise.all(list.map(describeUser)) };
  }

  const um = p.match(/^\/api\/admin\/users\/(u_[a-f0-9]{16})$/);
  if (um && method === 'POST') {
    const u = await findUser(um[1]);
    const { action, days } = await readBody(1024);
    if (action === 'member') {
      const d = Number(days);
      if (!(d > 0 && d <= 3660)) throw new auth.AuthError('天数要在 1～3660 之间');
      const from = planOf(u) === 'member' && u.planExpiresAt > Date.now() ? u.planExpiresAt : Date.now();
      await auth.setPlan(u.uid, 'member', from + d * 86400000);
    } else if (action === 'free') await auth.setPlan(u.uid, 'free');
    else if (action === 'disable') await auth.setStatus(u.uid, 'disabled');
    else if (action === 'enable') await auth.setStatus(u.uid, 'active');
    else throw new auth.AuthError('未知操作');
    await log(admin, action, u.phone, action === 'member' ? `${days} 天` : undefined);
    return { status: 200, body: await describeUser(await auth.getUser(u.uid)) };
  }

  const am = p.match(/^\/api\/admin\/users\/(u_[a-f0-9]{16})\/apps$/);
  if (am && method === 'GET') {
    await findUser(am[1]);
    return { status: 200, body: await store.forUser(am[1]).listApps() };
  }

  const one = p.match(/^\/api\/admin\/users\/(u_[a-f0-9]{16})\/apps\/([a-z0-9-]+)$/);
  if (one && method === 'GET') {
    await findUser(one[1]);
    const app = await store.forUser(one[1]).getApp(one[2]);
    return app ? { status: 200, body: app } : { status: 404, body: { error: '小应用不存在' } };
  }
  if (one && method === 'POST') {
    const u = await findUser(one[1]);
    const { action, reason } = await readBody(2048);
    const s = store.forUser(u.uid);
    if (action === 'block') {
      const r = String(reason || '').trim().slice(0, 200);
      if (!r) throw new auth.AuthError('请填写下架原因（会展示给用户）');
      await s.setBlocked(one[2], { at: Date.now(), reason: r });
      await log(admin, 'block-app', `${u.phone}/${one[2]}`, r);
    } else if (action === 'unblock') {
      await s.setBlocked(one[2], null);
      await log(admin, 'unblock-app', `${u.phone}/${one[2]}`);
    } else throw new auth.AuthError('未知操作');
    return { status: 200, body: (await s.getApp(one[2])).meta };
  }

  // 分享审核队列 / 举报
  if (p === '/api/admin/shares' && method === 'GET') {
    const status = query.get('status') || '';
    const open = await shares.listReports({ status: 'open' });
    const list = (await shares.list({ status: status || undefined })).slice(0, 200);
    const body = await Promise.all(list.map(async (s) => {
      const owner = await auth.getUser(s.ownerUid);
      return { ...s, ownerPhone: owner ? auth.maskPhone(owner.phone) : '（已注销）', openReports: open.filter((r) => r.shareId === s.id).length };
    }));
    return { status: 200, body };
  }
  const sh = p.match(/^\/api\/admin\/shares\/([a-z0-9]{10})$/);
  if (sh && method === 'GET') {
    const s = await shares.get(sh[1]);
    if (!s) return { status: 404, body: { error: '分享不存在' } };
    return { status: 200, body: { meta: s, html: await shares.getHtml(s.id), reports: await shares.listReports({ shareId: s.id }) } };
  }
  if (sh && method === 'POST') {
    const { action, reason } = await readBody(2048);
    const r = String(reason || '').trim().slice(0, 200);
    if (action !== 'approve' && !r) throw new auth.AuthError('请填写原因（会展示给作者）');
    const meta = await shares.moderate(sh[1], action, r, (uid) => store.forUser(uid));
    await log(admin, `share-${action}`, sh[1], r || undefined);
    return { status: 200, body: meta };
  }
  if (p === '/api/admin/reports' && method === 'GET') return { status: 200, body: await shares.listReports({ status: query.get('status') || undefined }) };

  if (p === '/api/admin/orders' && method === 'GET') {
    const list = await payments.listOrders();
    const body = await Promise.all(list.map(async ({ uid, ...o }) => ({ ...o, phone: (await auth.getUser(uid))?.phone || '（已注销）' })));
    return { status: 200, body };
  }

  if (p === '/api/admin/log' && method === 'GET') return { status: 200, body: await readLog() };
  if (p === '/api/admin/plans' && method === 'GET') return { status: 200, body: PLANS };

  return null;
}
