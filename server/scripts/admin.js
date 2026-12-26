// 管理脚本（在服务器的掌盒目录里运行），以后的管理后台也调用同样的函数。
//   node scripts/admin.js users                    列出所有用户
//   node scripts/admin.js member <手机号> <天数>     开通 / 续期会员（在原到期日基础上顺延）
//   node scripts/admin.js free <手机号>              改回免费版
//   node scripts/admin.js disable <手机号>           停用账号（登录和 MCP 密钥失效，数据保留）
//   node scripts/admin.js enable <手机号>            恢复账号
//   node scripts/admin.js usage [YYYY-MM]            查看某月用量（默认本月）
//   node scripts/admin.js release <apk> <版本号数字> <版本名> [更新说明] [--force]
//                                                    发布安卓新版本，App 打开时会提示更新（--force 为强制更新）
//   node scripts/admin.js release-ui <zip> <界面版本号> <最低安装包版本号>
//                                                    发布界面热更新，App 后台下载，下次打开生效
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import '../lib/env.js';
import * as auth from '../lib/auth.js';
import * as store from '../lib/store.js';
import * as usage from '../lib/usage.js';
import * as db from '../lib/db.js';
import { planOf } from '../lib/plans.js';

const [cmd, arg1, arg2] = process.argv.slice(2);
const fmtDate = (t) => (t ? new Date(t).toLocaleDateString('sv') : '—');
const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : `${Math.round(b / 1024)}KB`);

async function userByPhone(phone) {
  const u = await auth.findUserByPhone(auth.normalizePhone(phone));
  if (!u) { console.error(`找不到手机号 ${phone} 的用户`); process.exit(1); }
  return u;
}

async function describe(u) {
  const s = store.forUser(u.uid);
  const plan = planOf(u) === 'member' ? `会员 至${fmtDate(u.planExpiresAt)}` : '免费版';
  return `${u.phone}  ${u.uid}  ${plan}  ${u.status === 'active' ? '正常' : '已停用'}  小应用${(await s.listApps()).length}个  ${fmtSize(await s.storageBytes())}  注册${fmtDate(u.createdAt)}  最近登录${fmtDate(u.lastLoginAt)}`;
}

switch (cmd) {
  case 'users': {
    const list = await auth.listUsers();
    console.log(`共 ${list.length} 个用户`);
    for (const u of list) console.log(await describe(u));
    break;
  }
  case 'member': {
    const u = await userByPhone(arg1);
    const days = Number(arg2);
    if (!(days > 0)) { console.error('请给出天数，如：member 13800000000 30'); process.exit(1); }
    const from = planOf(u) === 'member' && u.planExpiresAt > Date.now() ? u.planExpiresAt : Date.now();
    console.log(await describe(await auth.setPlan(u.uid, 'member', from + days * 86400000)));
    break;
  }
  case 'free': console.log(await describe(await auth.setPlan((await userByPhone(arg1)).uid, 'free'))); break;
  case 'disable': console.log(await describe(await auth.setStatus((await userByPhone(arg1)).uid, 'disabled'))); break;
  case 'enable': console.log(await describe(await auth.setStatus((await userByPhone(arg1)).uid, 'active'))); break;
  case 'usage': {
    const month = arg1 || new Date().toLocaleDateString('sv').slice(0, 7);
    const phones = Object.fromEntries((await auth.listUsers()).map((u) => [u.uid, u.phone]));
    const sum = Object.entries(await usage.monthSummary(month)).sort((a, b) => (b[1].fetchBytes || 0) - (a[1].fetchBytes || 0));
    console.log(`${month} 用量（按联网流量排序）`);
    for (const [uid, c] of sum) console.log(`${phones[uid] || uid}  联网${c.fetchCount || 0}次  ${fmtSize(c.fetchBytes || 0)}`);
    if (!sum.length) console.log('暂无记录');
    break;
  }
  case 'release': {
    const [apk, code, name, ...rest] = process.argv.slice(3);
    const force = rest.includes('--force');
    const notes = rest.filter((x) => x !== '--force').join(' ') || '修复问题，提升体验';
    if (!apk || !fs.existsSync(apk) || !(Number(code) > 0) || !/^\d+\.\d+\.\d+$/.test(name || '')) {
      console.error('用法：release <apk 路径> <版本号数字，如 3> <版本名，如 1.0.2> [更新说明] [--force]');
      process.exit(1);
    }
    const dir = path.join(store.ROOT, 'downloads');
    fs.mkdirSync(dir, { recursive: true });
    const file = `zhanghe-${name}.apk`;
    fs.copyFileSync(apk, path.join(dir, file));
    // App 下载后用 sha256 校验，防止下载不完整或被中途篡改
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
    const latest = { versionCode: Number(code), versionName: name, notes, force, url: `/download/${file}`, size: fs.statSync(apk).size, sha256, publishedAt: Date.now() };
    store.writeJson(path.join(store.ROOT, 'app-latest.json'), latest);
    console.log(`已发布 ${name}（版本号 ${code}${force ? '，强制更新' : ''}）：${notes}`);
    break;
  }
  case 'release-ui': {
    const [zip, ver, minNative] = process.argv.slice(3);
    if (!zip || !fs.existsSync(zip) || !/^\d+$/.test(ver || '') || !/^\d+$/.test(minNative || '')) {
      console.error('用法：release-ui <zip 路径> <界面版本号> <最低安装包版本号>');
      process.exit(1);
    }
    const dir = path.join(store.ROOT, 'downloads');
    fs.mkdirSync(dir, { recursive: true });
    const file = `ui-${ver}.zip`;
    fs.copyFileSync(zip, path.join(dir, file));
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    store.writeJson(path.join(store.ROOT, 'ui-latest.json'), { version: Number(ver), minNative: Number(minNative), url: `/download/${file}`, size: fs.statSync(zip).size, sha256, publishedAt: Date.now() });
    console.log(`已发布界面 ${ver}（需要安装包版本号 ≥ ${minNative}）`);
    break;
  }
  default:
    console.log('用法见文件开头注释：users | member <手机号> <天数> | free | disable | enable | usage [YYYY-MM] | release | release-ui');
}
await db.close();
