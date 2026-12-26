// 桌面卡片的数据格式。卡片由手机原生模板绘制，不能跑小应用的代码，所以只接受这几种结构化数据。
//   { type: 'number',   title, value, unit?, sub? }          大数字，如「本周营收 ¥12,480」
//   { type: 'progress', title, value, max, unit?, sub? }     进度，如「今日喝水 750 / 2000 ml」
//   { type: 'list',     title, items: [文字 或 {text, done}], style?, sub? } 列表，最多 12 条（卡片小时只显示前几条）
//       style: 'todo' 待办勾选框（默认）/ 'bullet' 圆点 / 'number' 编号，如新闻头条
// 存在小应用数据的 __widget 键里。

export const WIDGET_KEY = '__widget';
const TYPES = new Set(['number', 'progress', 'list']);

const text = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

export function normalizeWidget(input) {
  if (!input || typeof input !== 'object') throw new Error('卡片数据必须是对象，如 { type: "number", title: "今日步数", value: 8000 }');
  if (!TYPES.has(input.type)) throw new Error('卡片 type 只能是 number、progress、list 之一');
  const w = { type: input.type, title: text(input.title, 20), updatedAt: Date.now() };
  if (input.type === 'number') {
    w.value = text(input.value, 14);
    w.unit = text(input.unit, 8);
    w.sub = text(input.sub, 40);
  } else if (input.type === 'progress') {
    const max = Number(input.max);
    w.max = Number.isFinite(max) && max > 0 ? max : 100;
    w.value = Math.min(Math.max(Number(input.value) || 0, 0), w.max * 10);
    w.unit = text(input.unit, 8);
    w.sub = text(input.sub, 40);
  } else {
    w.style = ['bullet', 'number'].includes(input.style) ? input.style : 'todo';
    w.sub = text(input.sub, 40);
    w.items = (Array.isArray(input.items) ? input.items : []).slice(0, 12)
      .map((i) => (typeof i === 'object' && i ? { text: text(i.text, 60), done: !!i.done } : { text: text(i, 60), done: false }))
      .filter((i) => i.text);
  }
  return w;
}

// 某个用户所有带卡片的小应用（给手机桌面卡片刷新用）
export async function listWidgets(userStore) {
  const apps = await userStore.listApps();
  const list = await Promise.all(apps.map(async (a) => ({ id: a.id, name: a.name, icon: a.icon, widget: (await userStore.kvAll(a.id))[WIDGET_KEY] || null })));
  return list.filter((a) => a.widget);
}
