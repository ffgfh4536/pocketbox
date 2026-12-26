// 生成 App 图标和启动页的源图（PNG），再交给 @capacitor/assets 切出安卓各尺寸。
// 用法：node assets-src/render.js && npx capacitor-assets generate --android --assetPath assets
import fs from 'node:fs';
import sharp from 'sharp';

fs.mkdirSync('assets', { recursive: true });

// 四个圆角方块（右下是金色圆块），以 (cx, cy) 为中心，单块边长 s、间距 g
function tiles(cx, cy, s, g, { light = '#ffffff', dim = 'rgba(255,255,255,.72)', gold = '#ffd166' } = {}) {
  const r = s * 0.3;
  const x0 = cx - s - g / 2, x1 = cx + g / 2, y0 = cy - s - g / 2, y1 = cy + g / 2;
  return `
    <rect x="${x0}" y="${y0}" width="${s}" height="${s}" rx="${r}" fill="${light}"/>
    <rect x="${x1}" y="${y0}" width="${s}" height="${s}" rx="${r}" fill="${dim}"/>
    <rect x="${x0}" y="${y1}" width="${s}" height="${s}" rx="${r}" fill="${dim}"/>
    <rect x="${x1}" y="${y1}" width="${s}" height="${s}" rx="${s / 2}" fill="${gold}"/>`;
}

const gradient = `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
  <stop offset="0" stop-color="#6c7cff"/><stop offset="1" stop-color="#3d5afe"/></linearGradient></defs>`;

const files = {
  // 完整图标（旧版安卓、应用商店展示图），启动器会自己裁圆角
  'icon-only.png': `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">${gradient}
    <rect width="1024" height="1024" fill="url(#g)"/>${tiles(512, 512, 240, 64)}</svg>`,
  // 自适应图标前景：图案控制在中间 66% 的安全区内
  'icon-foreground.png': `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">${tiles(512, 512, 200, 54)}</svg>`,
  'icon-background.png': `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">${gradient}
    <rect width="1024" height="1024" fill="url(#g)"/></svg>`,
  // 启动页：和 App 背景同色，中间放图标
  'splash.png': splash('#f6f5f2'),
  'splash-dark.png': splash('#111113'),
};

function splash(bg) {
  const c = 1366, size = 420, r = size * 0.23;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="2732" height="2732">${gradient}
    <rect width="2732" height="2732" fill="${bg}"/>
    <rect x="${c - size / 2}" y="${c - size / 2}" width="${size}" height="${size}" rx="${r}" fill="url(#g)"/>
    ${tiles(c, c, 98, 26)}</svg>`;
}

for (const [name, svg] of Object.entries(files)) {
  await sharp(Buffer.from(svg)).png().toFile(`assets/${name}`);
  console.log(`assets/${name}`);
}
