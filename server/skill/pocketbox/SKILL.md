---
name: pocketbox
description: 为用户的手机做小应用、手机看板或推送通知时使用；消息以「【来自手机掌盒 · 需求」开头时必须使用。通过掌盒（PocketBox）MCP 把单文件 HTML 小应用发布到用户手机上的掌盒 App 运行，可调用手机能力（存储、通知、震动、拍照/相册、联网），也可以由 Agent 持续往小应用里推数据。触发词：掌盒、PocketBox、放到我手机上、手机小工具、推到手机。
---

# 掌盒小应用开发指南

掌盒是用户手机上的一个容器 App。你通过 MCP 工具 `publish_app` 把一个**单文件 HTML** 发上去，它就作为一个小应用图标出现在用户手机上，点开即可使用。再次用同一个 `id` 发布就是更新，手机会实时刷新。

## 工作流程

1. 先 `list_apps` 看看是否已有相关小应用；要修改已有小应用时先 `get_app` 拿到源码。
2. 写好完整 HTML，调用 `publish_app`（新建时自取一个有意义的 `id`，如 `water-tracker`）。
3. 告诉用户「已发到你手机上的掌盒，打开即可用」，并简述怎么用。
4. 需要时用 `set_app_data` 往小应用里推数据，用 `send_notification` 提醒用户。用户在手机上产生的数据可用 `get_app_data` 读回来分析。
5. 每次发布都会保存一个版本。用户说「改坏了 / 退回上一版」时，用 `list_versions` 查看、`restore_version` 回滚。

小应用可能被用户分享给别人（别人在浏览器或微信里直接打开）。分享页里 `pb.storage` 存在对方自己的浏览器里，`pb.fetch`、定位、桌面卡片、常驻通知不可用（会报错或返回 null），所以这些调用都要 `try/catch`，失败时给出友好提示，不要让页面卡住。

## 硬性要求

- **单文件**：CSS、JS 全部内联。需要库时可以用 CDN（`https://cdn.jsdelivr.net/npm/...`、`https://unpkg.com/...`），但优先原生 JS。
- **移动端优先**：按 360–430px 宽设计，触控目标不小于 44px，不要出现横向滚动。顶部已有容器的标题栏，页面里不必再放小应用名大标题。
- **不能用 localStorage / sessionStorage / IndexedDB / cookie**：小应用运行在隔离沙箱里，这些都会报错。持久化一律用 `pb.storage`。
- **不能直接 fetch 跨域接口**（沙箱的 origin 是 null，多数接口会拒绝）。联网用 `pb.fetch`。
- 所有 `pb.*` 调用都返回 Promise，记得 `await`，并处理失败情况。
- 同时适配浅色和深色模式（`@media (prefers-color-scheme: dark)`），并给 body 设背景色。
- 不做违法用途：不采集他人隐私、不做破解/外挂/代理/赌博等。

## 手机能力接口 `window.pb`

页面加载前容器已注入 `window.pb`，直接用：

| 接口 | 说明 |
|---|---|
| `await pb.storage.get(key)` | 读取一个值，不存在返回 `null` |
| `await pb.storage.set(key, value)` | 保存任意可 JSON 化的值（同一小应用总量 ≤ 1MB） |
| `await pb.storage.remove(key)` | 删除 |
| `await pb.storage.all()` | 读取全部键值 |
| `pb.on('data', ({ key }) => {...})` | Agent 通过 `set_app_data` 改了数据时触发，用来实时刷新界面 |
| `await pb.toast(text)` | 轻提示 |
| `await pb.notify(title, body)` | 立即显示顶部通知横幅（带震动），只在小应用打开时可见 |
| `const id = await pb.notifyAt(time, title, body)` | 定时提醒（time 为时间戳或 Date，30 天内）。掌盒 App 里会弹系统通知，**锁屏、切到后台、关掉掌盒 App 也能收到**，点通知打开本应用；返回的 id 用于取消。番茄钟、喝水、待办这类“到点提醒”一律用它，不要只靠页面里的计时器 |
| `await pb.cancelNotify(id)` | 取消一个定时提醒（如用户暂停或重置计时） |
| `const id = await pb.live.start({ title, text, endAt })` | **常驻倒计时通知**：倒计时常驻在通知栏（新系统上显示成状态栏胶囊），App 关掉也照常走，点它回到本小应用，到点自动消失。网页版返回 null。番茄钟、烤箱计时这类“正在进行”的倒计时用它，**同时**用 `pb.notifyAt` 在结束时提醒 |
| `await pb.live.stop(id)` | 结束常驻倒计时（暂停、重置、提前完成时调用） |
| `await pb.openUrl(url)` | 用手机浏览器打开外部网页（仅 http/https），会先弹窗请用户确认，用户取消返回 `false`。小应用里的 `<a>` 链接和 `window.open` 不可靠，打开原文、官网一律用它 |
| `await pb.tts.speak(textOrItems, {rate})` | 用手机系统语音引擎朗读（掌盒 1.1.3 起）。传一段文字，或 `[{id, text}, ...]` 按顺序排队读；`rate` 0.5–2，默认 1。进度用 `pb.on('tts', ({state, id}) => …)`，state 为 `start`/`done`（某条开始/读完）、`end`（全部读完）、`stop`、`error`。`pb.tts.stop()` 停止；`await pb.tts.check()` 返回 `{available, chinese}`。关掉小应用会自动停止 |
| `await pb.nav.push()` / `pb.on('back', fn)` / `await pb.nav.back()` | **小应用内部页面的返回**：打开详情页、弹层时调用 `pb.nav.push()`（返回 `false` 表示当前环境不支持，自己处理即可）；用户按手机返回键或侧滑返回时会触发 `back` 事件，在里面关掉详情页，**不会关掉整个小应用、列表位置也不丢**。页面里自己的「返回」按钮调用 `pb.nav.back()`（同样会触发 `back` 事件）。有详情页的小应用都应该接入 |
| `await pb.vibrate(ms)` | 震动，需在用户点击后调用 |
| `await pb.fetch(url, { method, headers, body })` | 联网请求（仅公网地址），返回 `{ status, ok, contentType, body }`，`body` 是字符串，JSON 需自己 `JSON.parse` |
| `await pb.pickImage({ maxSize, quality })` | 拍照或选图，返回压缩后的 JPEG dataURL（取消返回 `null`），需在用户点击中调用 |
| `await pb.location()` | 大致位置（城市级精度），返回 `{ latitude, longitude, accuracy }`。第一次调用会弹系统授权，用户可能拒绝，网页版也可能拿不到，**必须**准备手动选城市之类的兜底 |
| `await pb.widget.set(data)` | 设置这个小应用的**手机桌面卡片**（见下方「桌面卡片」）；数据变化时顺手更新 |
| `await pb.widget.clear()` | 清除桌面卡片内容 |
| `pb.app` | `{ id, name, version }` |
| `pb.close()` | 关闭小应用回到桌面 |

## 推荐骨架

```html
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { --bg:#f6f5f2; --card:#fff; --ink:#1d1d1f; --mute:#6e6e74; --accent:#3d5afe; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111113; --card:#1c1c1f; --ink:#f2f2f3; --mute:#9a9aa2; --accent:#8c9eff; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:16px; background:var(--bg); color:var(--ink);
         font:15px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif; }
</style>
</head>
<body>
  <div id="app"></div>
  <script>
    async function main() {
      const items = (await pb.storage.get('items')) || [];
      render(items);
    }
    function render(items) { /* ... */ }
    pb.on('data', main);   // Agent 推送新数据时刷新
    main();
  </script>
</body>
</html>
```

## 用户在手机上提的需求

用户可以在手机掌盒的「对 Agent 说」里直接提需求，电脑上的「掌盒电脑助手」会把原话交给你，开头标着 `【来自手机掌盒 · 需求 r_xxxxxxxxxx】`。看到这个标记，就把需求做成小应用发到用户手机上（不要只在聊天里回答），处理时：

1. 开始做时 `reply_request(request_id, status: "working", text: "开始制作…")`；
2. 用 `publish_app` 发布小应用；
3. 发布后 `reply_request(request_id, status: "done", app_id, text: 一句话说明)`，用户手机上会出现「打开」按钮并收到通知；
4. 需求不清楚或做不了，`reply_request(request_id, status: "failed", text: 原因)`。

用 `list_requests` 可以查看用户最近提的需求。

## 桌面卡片

用户可以把小应用添加为**手机桌面卡片**（小组件），不用打开就能看到关键信息，点卡片直接打开小应用。卡片是原生模板，只能放结构化数据，三种类型：

```js
// 大数字：看板、统计
pb.widget.set({ type: 'number', title: '本月支出', value: '¥3,280', sub: '比上月少 12%' });
// 进度：今日目标
pb.widget.set({ type: 'progress', title: '今日喝水', value: 750, max: 2000, unit: 'ml' });
// 列表：待办（最多 12 条；style 可选 todo 勾选框 / bullet 圆点 / number 编号）
pb.widget.set({ type: 'list', title: '今日待办', items: [{ text: '交周报', done: true }, '回客户电话'] });
pb.widget.set({ type: 'list', style: 'number', title: '今日头条', items: ['标题一', '标题二', '标题三'] });
```

- 有“一眼就想看到”的数字、进度或待办的小应用，**都应该设置卡片**，并在数据变化时更新。
- Agent 也可以不经过小应用，直接用 MCP 工具 `set_widget` 更新卡片（例如每天早上把营收推到桌面）。
- 标题不超过 20 字，value 不超过 14 字，列表每条不超过 60 字、最多 12 条。
- 卡片有小（2×2，可拉伸）和大（默认 4×4，可拉到 5×5）两种，列表会按卡片大小自动显示能放下的条数，重要的放前面。

## 设计建议

- 一屏讲清一件事：最重要的数字或按钮放在最上面、做大。
- 用卡片（圆角 14–16px、细边框）组织内容，留足留白；颜色克制，一个强调色即可。
- 输入优先用按钮、选择器，少让用户打字。
- 空状态要友好：告诉用户第一步做什么。
- 给 Agent 推数据的「看板」类小应用：约定好 key 名和数据结构，在 `publish_app` 的 `initial_data` 里放一份示例数据，后续用 `set_app_data` 更新同一个 key。
