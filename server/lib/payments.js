// 支付：下单 → 用户付款 → 支付平台回调（notify）→ 校验金额 → 开通 / 续期会员。
// 现在只有「模拟支付」通道（PB_PAY_MOCK=1）用来跑通流程；拿到商户号后在 PROVIDERS 里加微信支付 / 支付宝：
//   - create(order) 返回给 App 拉起支付需要的参数
//   - verifyNotify(rawBody, headers) 验签并解析出 { orderId, tradeNo, amount }，交给 markPaid
// 订单存 orders 表。开通会员只在 markPaid 里做，并且幂等（回调重复到达不会重复加天数）。
import crypto from 'node:crypto';
import { q, one, tx } from './db.js';
import * as auth from './auth.js';
import { planOf } from './plans.js';

const EXPIRE_MS = 30 * 60 * 1000; // 30 分钟没付款自动关闭

// 商品（金额单位：分）。价格还没定，先用占位价；PB_PRODUCTS 可整体覆盖。
export const PRODUCTS = process.env.PB_PRODUCTS ? JSON.parse(process.env.PB_PRODUCTS) : {
  member_month: { name: '会员 · 1 个月', amount: 1500, days: 31 },
  member_year: { name: '会员 · 1 年', amount: 12800, days: 366 },
};

const PROVIDERS = {
  mock: {
    enabled: () => process.env.PB_PAY_MOCK === '1',
    name: '模拟支付（测试）',
    create: (order) => ({ mock: true, orderId: order.id }),
  },
  // wechat: { enabled: () => !!process.env.WXPAY_MCH_ID, name: '微信支付', create, verifyNotify }  —— 商户号下来后实现
  // alipay: { enabled: () => !!process.env.ALIPAY_APP_ID, name: '支付宝', create, verifyNotify }
};

export const channels = () => Object.entries(PROVIDERS).filter(([, p]) => p.enabled()).map(([key, p]) => ({ key, name: p.name }));

const toOrder = (r) => ({
  id: r.id, uid: r.uid, product: r.product, name: r.name, amount: r.amount, days: r.days, channel: r.channel, status: r.status,
  createdAt: Number(r.created_at), paidAt: r.paid_at == null ? null : Number(r.paid_at), tradeNo: r.trade_no,
});
const publicOrder = ({ uid, tradeNo, days, ...o }) => o;

// 超时未付的订单关掉
const expire = () => q("UPDATE orders SET status = 'closed' WHERE status = 'created' AND created_at < ?", [Date.now() - EXPIRE_MS]);

export async function listOrders(uid) {
  await expire();
  const rows = uid ? await q('SELECT * FROM orders WHERE uid = ? ORDER BY created_at DESC LIMIT 50', [uid]) : await q('SELECT * FROM orders ORDER BY created_at DESC LIMIT 300');
  return rows.map(toOrder);
}

export async function getOrder(uid, id) {
  await expire();
  const r = await one('SELECT * FROM orders WHERE id = ? AND uid = ?', [id, uid]);
  return r ? publicOrder(toOrder(r)) : null;
}
export const listMyOrders = async (uid) => (await listOrders(uid)).map(publicOrder);

export async function createOrder(uid, productKey, channel) {
  const product = PRODUCTS[productKey];
  if (!product) throw new auth.AuthError('商品不存在');
  const provider = PROVIDERS[channel];
  if (!provider?.enabled()) throw new auth.AuthError('该支付方式暂不可用');
  await expire();
  const { n } = await one("SELECT COUNT(*) AS n FROM orders WHERE uid = ? AND status = 'created'", [uid]);
  if (n >= 5) throw new auth.AuthError('未支付的订单太多，请稍后再试', 429);
  const order = {
    id: `o_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`,
    uid, product: productKey, name: product.name, amount: product.amount, days: product.days,
    channel, status: 'created', createdAt: Date.now(), paidAt: null,
  };
  await q('INSERT INTO orders (id, uid, product, name, amount, days, channel, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [order.id, uid, productKey, order.name, order.amount, order.days, channel, 'created', order.createdAt]);
  return { order: publicOrder(order), pay: provider.create(order) };
}

// 支付成功（只能由验过签的回调、或模拟通道调用）。幂等：已付款的订单直接返回。
// 在事务里锁住订单行，两个回调同时到达也只会开通一次。
export async function markPaid(orderId, { tradeNo, amount, channel }) {
  return tx(async (c) => {
    const o = await c.one('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!o) throw new Error(`订单不存在 ${orderId}`);
    if (o.channel !== channel) throw new Error('支付通道不一致');
    if (o.status === 'paid') return { order: toOrder(o), already: true };
    if (Number(amount) !== o.amount) throw new Error(`金额不一致：订单 ${o.amount}，实付 ${amount}`);
    // 超时关闭后又付了款：仍然认账（钱已经收了），照常开通
    const u = await c.one('SELECT plan, plan_expires_at FROM users WHERE uid = ? FOR UPDATE', [o.uid]);
    if (!u) throw new Error('用户已注销');
    const user = { plan: u.plan, planExpiresAt: u.plan_expires_at == null ? null : Number(u.plan_expires_at) };
    const from = planOf(user) === 'member' && user.planExpiresAt > Date.now() ? user.planExpiresAt : Date.now();
    const expiresAt = from + o.days * 86400000;
    const now = Date.now();
    await c.q("UPDATE users SET plan = 'member', plan_expires_at = ? WHERE uid = ?", [expiresAt, o.uid]);
    await c.q("UPDATE orders SET status = 'paid', paid_at = ?, trade_no = ?, plan_expires_at = ? WHERE id = ?", [now, tradeNo || null, expiresAt, orderId]);
    return { order: { ...toOrder(o), status: 'paid', paidAt: now }, already: false };
  });
}

// 模拟付款：只在模拟通道开启时可用，相当于支付平台发来一次成功回调
export async function mockPay(uid, orderId) {
  if (!PROVIDERS.mock.enabled()) throw new auth.AuthError('模拟支付未开启', 403);
  const o = await one('SELECT * FROM orders WHERE id = ? AND uid = ?', [orderId, uid]);
  if (!o || o.channel !== 'mock') throw new auth.AuthError('订单不存在', 404);
  return markPaid(orderId, { tradeNo: `mock_${Date.now()}`, amount: o.amount, channel: 'mock' });
}

// 收入汇总（管理后台用）：只算真实通道，模拟订单单独计数
export async function summary() {
  const r = await one(`SELECT
    SUM(CASE WHEN channel <> 'mock' THEN 1 ELSE 0 END) AS paid_orders,
    SUM(CASE WHEN channel <> 'mock' THEN amount ELSE 0 END) AS revenue,
    SUM(CASE WHEN channel = 'mock' THEN 1 ELSE 0 END) AS mock_paid
    FROM orders WHERE status = 'paid'`);
  return { paidOrders: Number(r.paid_orders || 0), revenue: Number(r.revenue || 0), mockPaid: Number(r.mock_paid || 0) };
}
