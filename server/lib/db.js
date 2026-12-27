// 数据库连接。没配 PB_DB_URL 时用内置的 SQLite（见 db-sqlite.js），数据在 data/pocketbox.db；
// 用户多时换 MySQL 8.4：PB_DB_URL=mysql://user:pass@127.0.0.1:3306/pocketbox
// 表结构只用通用写法，以后迁到阿里云 RDS MySQL 时直接导出导入、改连接串即可。
// 时间一律存毫秒时间戳（BIGINT），和代码里的 Date.now() 一致；JSON 数据存 LONGTEXT，由代码负责解析。
import path from 'node:path';
import mysql from 'mysql2/promise';
import { openSqlite } from './db-sqlite.js';

// 第一次用到时才连接：发布安装包等不碰数据库的管理命令不需要配置 PB_DB_URL
const URL_ = process.env.PB_DB_URL || '';
export const engine = !URL_ || URL_.startsWith('sqlite:') ? 'sqlite' : 'mysql';
let lite = null;
const getLite = () => (lite ||= openSqlite(URL_ ? URL_.slice('sqlite:'.length) : path.resolve(process.env.POCKETBOX_DATA || 'data', 'pocketbox.db')));
let pool = null;
function getPool() {
  if (pool) return pool;
  pool = mysql.createPool({
    uri: process.env.PB_DB_URL,
    connectionLimit: Number(process.env.PB_DB_POOL || 8),
    charset: 'utf8mb4_unicode_ci',
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true,
  });
  return pool;
}

// 查询，返回行数组（写操作返回结果对象）
export async function q(sql, params = []) {
  if (engine === 'sqlite') return (await getLite()).q(sql, params);
  const [rows] = await getPool().query(sql, params);
  return rows;
}
export const one = async (sql, params) => (await q(sql, params))[0] || null;

// 事务：fn 收到一个带 q / one 的连接
export async function tx(fn) {
  if (engine === 'sqlite') return (await getLite()).tx(fn);
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const c = {
      q: async (sql, params = []) => (await conn.query(sql, params))[0],
      one: async (sql, params = []) => (await conn.query(sql, params))[0][0] || null,
    };
    const r = await fn(c);
    await conn.commit();
    return r;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export const parse = (text, fallback) => {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    uid CHAR(18) PRIMARY KEY,
    phone VARCHAR(20) NOT NULL UNIQUE,
    mcp_key VARCHAR(64) NOT NULL UNIQUE,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    plan VARCHAR(16) NOT NULL DEFAULT 'free',
    plan_expires_at BIGINT NULL,
    created_at BIGINT NOT NULL,
    agreed_at BIGINT NULL,
    last_login_at BIGINT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    exp BIGINT NOT NULL,
    INDEX (uid), INDEX (exp)
  )`,
  // 一次性登录链接（安装脚本生成，手机扫码登录用），只存令牌的 SHA-256
  `CREATE TABLE IF NOT EXISTS login_links (
    token_hash CHAR(64) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    exp BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS apps (
    uid CHAR(18) NOT NULL,
    id VARCHAR(40) NOT NULL,
    name VARCHAR(40) NOT NULL,
    icon VARCHAR(16) NOT NULL,
    description VARCHAR(400) NOT NULL DEFAULT '',
    version INT NOT NULL,
    html LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    visibility VARCHAR(16) NOT NULL DEFAULT 'private',
    share_id VARCHAR(16) NULL,
    review_status VARCHAR(16) NOT NULL DEFAULT 'none',
    opens INT NOT NULL DEFAULT 0,
    favorites INT NOT NULL DEFAULT 0,
    last_opened_at BIGINT NULL,
    blocked_at BIGINT NULL,
    blocked_reason VARCHAR(400) NULL,
    forked_from VARCHAR(16) NULL,
    PRIMARY KEY (uid, id)
  )`,
  `CREATE TABLE IF NOT EXISTS app_versions (
    uid CHAR(18) NOT NULL,
    app_id VARCHAR(40) NOT NULL,
    version INT NOT NULL,
    html LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (uid, app_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS app_kv (
    uid CHAR(18) NOT NULL,
    app_id VARCHAR(40) NOT NULL,
    data LONGTEXT NOT NULL,
    PRIMARY KEY (uid, app_id)
  )`,
  `CREATE TABLE IF NOT EXISTS layouts (
    uid CHAR(18) PRIMARY KEY,
    items LONGTEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inbox (
    id CHAR(36) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    app_id VARCHAR(40) NULL,
    at BIGINT NOT NULL,
    is_read TINYINT NOT NULL DEFAULT 0,
    INDEX (uid, at)
  )`,
  `CREATE TABLE IF NOT EXISTS requests (
    id CHAR(12) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    text TEXT NOT NULL,
    executor VARCHAR(16) NOT NULL DEFAULT 'helper',
    status VARCHAR(16) NOT NULL,
    app_id VARCHAR(40) NULL,
    updates LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NULL,
    INDEX (uid, created_at)
  )`,
  `CREATE TABLE IF NOT EXISTS pc_turns (
    id CHAR(12) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    kind VARCHAR(8) NOT NULL DEFAULT 'chat',
    text MEDIUMTEXT NOT NULL,
    files LONGTEXT NULL,
    reply MEDIUMTEXT NULL,
    steps LONGTEXT NULL,
    status VARCHAR(16) NOT NULL,
    error VARCHAR(400) NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    INDEX (uid, created_at)
  )`,
  `CREATE TABLE IF NOT EXISTS shares (
    id VARCHAR(16) PRIMARY KEY,
    owner_uid CHAR(18) NOT NULL,
    app_id VARCHAR(40) NOT NULL,
    version INT NOT NULL,
    name VARCHAR(40) NOT NULL,
    icon VARCHAR(16) NOT NULL,
    description VARCHAR(400) NOT NULL DEFAULT '',
    html LONGTEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    review LONGTEXT NULL,
    views INT NOT NULL DEFAULT 0,
    favorites INT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    INDEX (owner_uid), INDEX (status, updated_at)
  )`,
  `CREATE TABLE IF NOT EXISTS share_favorites (
    share_id VARCHAR(16) NOT NULL,
    uid CHAR(18) NOT NULL,
    at BIGINT NOT NULL,
    PRIMARY KEY (share_id, uid)
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id VARCHAR(16) PRIMARY KEY,
    share_id VARCHAR(16) NOT NULL,
    reason VARCHAR(32) NOT NULL,
    detail VARCHAR(600) NOT NULL DEFAULT '',
    reporter VARCHAR(40) NOT NULL,
    at BIGINT NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'open',
    note VARCHAR(400) NULL,
    resolved_at BIGINT NULL,
    INDEX (share_id, status), INDEX (status, at)
  )`,
  `CREATE TABLE IF NOT EXISTS orders (
    id VARCHAR(32) PRIMARY KEY,
    uid CHAR(18) NOT NULL,
    product VARCHAR(32) NOT NULL,
    name VARCHAR(64) NOT NULL,
    amount INT NOT NULL,
    days INT NOT NULL,
    channel VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    created_at BIGINT NOT NULL,
    paid_at BIGINT NULL,
    trade_no VARCHAR(64) NULL,
    plan_expires_at BIGINT NULL,
    INDEX (uid, created_at), INDEX (status, created_at)
  )`,
  `CREATE TABLE IF NOT EXISTS usage_daily (
    day CHAR(10) NOT NULL,
    uid CHAR(18) NOT NULL,
    k VARCHAR(32) NOT NULL,
    n BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (day, uid, k)
  )`,
  `CREATE TABLE IF NOT EXISTS admin_log (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    at BIGINT NOT NULL,
    admin VARCHAR(20) NOT NULL,
    action VARCHAR(32) NOT NULL,
    target VARCHAR(120) NULL,
    detail VARCHAR(400) NULL
  )`,
];

// 启动时建表（已存在就跳过）
// 已有的表升级：[检查是否需要, 升级语句]。只做加列、放宽类型这类不丢数据的改动
const UPGRADES = [
  ["SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'pc_turns' AND column_name = 'files'",
    'ALTER TABLE pc_turns ADD COLUMN files MEDIUMTEXT NULL AFTER text'],
  ["SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'pc_turns' AND column_name = 'text' AND data_type = 'mediumtext'",
    'ALTER TABLE pc_turns MODIFY text MEDIUMTEXT NOT NULL'],
  // 一条消息最多 20 张图，原图密文可能超过 16MB
  ["SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'pc_turns' AND column_name = 'files' AND data_type = 'longtext'",
    'ALTER TABLE pc_turns MODIFY files LONGTEXT NULL'],
];
export async function migrate() {
  if (engine === 'sqlite') return (await getLite()).migrate(SCHEMA);
  for (const sql of SCHEMA) await q(`${sql} DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  for (const [check, upgrade] of UPGRADES) if (!(await one(check))) await q(upgrade);
}

export const close = async () => {
  if (pool) await pool.end();
  if (lite) await (await lite).close();
  pool = null;
  lite = null;
};
