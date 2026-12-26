// 自动读取 server 目录旁边的 pocketbox.env（位置可用 PB_ENV_FILE 指定），服务和管理脚本都走这里。
// 环境变量里已经有的值不覆盖。
import fs from 'node:fs';
import path from 'node:path';

const file = process.env.PB_ENV_FILE || path.resolve(process.cwd(), '..', 'pocketbox.env');
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}
