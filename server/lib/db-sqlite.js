// 内置数据库：没配 PB_DB_URL 时用 Node 自带的 SQLite，不用另装数据库，数据就是 data/pocketbox.db 这个文件。
// 业务代码统一按 MySQL 的写法写，这里把用到的几处差异翻译成 SQLite 的写法。
import fs from 'node:fs';
import path from 'node:path';

const isRead = (sql) => /^\s*SELECT/i.test(sql);

export function translate(sql) {
  return sql
    .replace(/\s+FOR UPDATE\b/gi, '')
    .replace(/\bINSERT IGNORE\b/gi, 'INSERT OR IGNORE')
    .replace(/\bON DUPLICATE KEY UPDATE\b/gi, 'ON CONFLICT DO UPDATE SET')
    .replace(/\bLENGTH\(/gi, 'octet_length(')
    .replace(/^\s*RENAME TABLE (\w+) TO (\w+)/i, 'ALTER TABLE $1 RENAME TO $2');
}

// 建表语句：自增主键换写法，行内 INDEX 拆成单独的 CREATE INDEX
export function translateSchema(sql) {
  const table = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)[1];
  const indexes = [];
  const body = sql
    .replace(/BIGINT AUTO_INCREMENT PRIMARY KEY/g, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/,\s*INDEX \(([^)]+)\)/g, (_, cols) => { indexes.push(cols); return ''; });
  return [body, ...indexes.map((cols) => `CREATE INDEX IF NOT EXISTS ix_${table}_${cols.replace(/\W+/g, '_')} ON ${table} (${cols})`)];
}

const bind = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
export function run(conn, sql, params = []) {
  const args = [];
  let i = 0;
  // 数组参数（IN (?)）展开成多个问号
  const text = translate(sql).replace(/\?/g, () => {
    const v = params[i++];
    if (!Array.isArray(v)) { args.push(bind(v)); return '?'; }
    args.push(...v.map(bind));
    return v.map(() => '?').join(', ');
  });
  const st = conn.prepare(text);
  if (isRead(text)) return st.all(...args);
  return { affectedRows: Number(st.run(...args).changes) };
}

export async function openFile(file) {
  let DatabaseSync;
  // Node 22 会提示 SQLite 还在试验阶段，用到的都是稳定的基本功能，不让这条提示混进输出
  const warn = process.emitWarning;
  process.emitWarning = (w, ...rest) => { if (!String(w?.message || w).includes('SQLite')) warn.call(process, w, ...rest); };
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch {
    throw new Error('内置数据库需要 Node.js 22.13 以上，请升级 Node.js，或用 PB_DB_URL 配置 MySQL');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const conn = new DatabaseSync(file);
  conn.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  return conn;
}

export async function openSqlite(file) {
  // 写操作和事务用一个连接、排队执行；事务外的读用另一个连接，看不到没提交的内容
  const writer = await openFile(file);
  const reader = await openFile(file);
  let tail = Promise.resolve();
  const exclusive = (fn) => {
    const p = tail.then(fn);
    tail = p.catch(() => {});
    return p;
  };
  return {
    q: async (sql, params) => (isRead(sql) ? run(reader, sql, params) : exclusive(() => run(writer, sql, params))),
    tx: (fn) => exclusive(async () => {
      writer.exec('BEGIN IMMEDIATE');
      try {
        const c = {
          q: async (sql, params) => run(writer, sql, params),
          one: async (sql, params) => run(writer, sql, params)[0] || null,
        };
        const r = await fn(c);
        writer.exec('COMMIT');
        return r;
      } catch (err) {
        try { writer.exec('ROLLBACK'); } catch { /* 出错时可能已经自动回滚 */ }
        throw err;
      }
    }),
    migrate: (schema) => exclusive(() => { for (const sql of schema) for (const s of translateSchema(sql)) writer.exec(s); }),
    close: () => exclusive(() => { reader.close(); writer.close(); }),
  };
}
