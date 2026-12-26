// 把手机端界面（../server/public）复制到 www/，写入 App 要连接的服务器地址和界面版本号。
// 服务器地址：环境变量 PB_API_BASE（必填），如 https://box.example.com。
// 界面版本号来自 ../server/ui-version.json；PB_UI_OUT 可指定输出目录（发布热更新时用）。
import fs from 'node:fs';
import path from 'node:path';

const API_BASE = (process.env.PB_API_BASE || '').replace(/\/$/, '');
if (!/^https?:\/\/[^/]+$/.test(API_BASE)) { console.error('请先设置 PB_API_BASE（掌盒服务的地址），如 https://box.example.com'); process.exit(1); }
// 安卓默认禁止 http：用 http 的服务器要先写进 network_security_config.xml，否则装上后连不上
if (API_BASE.startsWith('http:')) {
  const allow = fs.readFileSync(path.resolve(import.meta.dirname, 'android/app/src/main/res/xml/network_security_config.xml'), 'utf8');
  if (!allow.includes(`>${new URL(API_BASE).hostname}<`)) console.warn(`注意：${API_BASE} 是 http，还没加进 network_security_config.xml，App 会连不上`);
}
const UI_VERSION = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../server/ui-version.json'), 'utf8')).version;
const src = path.resolve(import.meta.dirname, '../server/public');
const out = path.resolve(process.env.PB_UI_OUT || path.join(import.meta.dirname, 'www'));

fs.rmSync(out, { recursive: true, force: true });
// 管理后台只在电脑浏览器里用、分享页由服务器直接提供，都不打进 App
fs.cpSync(src, out, { recursive: true, filter: (f) => !['admin.html', 'share.html'].includes(path.basename(f)) });

const indexFile = path.join(out, 'index.html');
let html = fs.readFileSync(indexFile, 'utf8');
for (const [name, value] of [['pb-api', API_BASE], ['pb-ui', UI_VERSION]]) {
  const tag = `<meta name="${name}" content="">`;
  if (!html.includes(tag)) throw new Error(`index.html 里没找到 ${name} 标签`);
  html = html.replace(tag, `<meta name="${name}" content="${value}">`);
}
fs.writeFileSync(indexFile, html);
console.log(`界面已生成：${out}（服务器 ${API_BASE}，界面版本 ${UI_VERSION}）`);
