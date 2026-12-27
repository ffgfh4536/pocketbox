// 测试用的临时数据库。PB_TEST_DB=sqlite 时测内置数据库（建一个临时文件），否则测 MySQL：每次测试新建一个 pbtest_xxx 库，测完删掉。
// 连接串（不含库名）来自 PB_TEST_DB_URL，或用户目录下的 .pocketbox-test-db 文件，
// 如 mysql://pbtest:密码@127.0.0.1:3307/ （本机通过 SSH 隧道连服务器上的数据库）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { openFile, run } from '../lib/db-sqlite.js';

function baseUrl() {
  if (process.env.PB_TEST_DB_URL) return process.env.PB_TEST_DB_URL;
  const file = path.join(os.homedir(), '.pocketbox-test-db');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  throw new Error('没有测试数据库：设置 PB_TEST_DB_URL，或在用户目录放 .pocketbox-test-db（内容如 mysql://pbtest:密码@127.0.0.1:3307/）');
}

async function createSqlite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbtest-'));
  const file = path.join(dir, 'test.db');
  const conn = await openFile(file);
  return {
    sqlite: true,
    url: `sqlite:${file}`,
    query: async (sql, params) => run(conn, sql, params),
    drop: async () => { conn.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); },
  };
}

export async function createTestDb() {
  if (process.env.PB_TEST_DB === 'sqlite') return createSqlite();
  const base = baseUrl().replace(/\/?$/, '/');
  const name = `pbtest_${crypto.randomBytes(4).toString('hex')}`;
  const conn = await mysql.createConnection({ uri: base });
  await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.query(`USE \`${name}\``);
  return {
    url: `${base}${name}`,
    // 测试里直接查库（如检查注销后数据是否删干净）
    query: async (sql, params) => (await conn.query(sql, params))[0],
    drop: async () => { await conn.query(`DROP DATABASE IF EXISTS \`${name}\``); await conn.end(); },
  };
}
