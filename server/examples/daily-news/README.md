# 每日新闻（只收国内新闻）

手机上的新闻早报：未读红点、详情、事件进展时间线、收藏、搜索、朗读、桌面卡片。新闻由你自己的 Agent 从国内媒体整理，`push.mjs` 检查后推到手机。

**只收国内新闻**：每条都要带原文链接，链接和配图必须来自 `push.mjs` 里 `DOMESTIC` 列出的国内媒体或政府网站，否则整期拒绝推送。

## 用法

先配好电脑助手的 `server/helper/config.json`，或设置环境变量 `PB_URL`、`PB_KEY`。然后在本目录运行：

```bash
node push.mjs publish                  # 把小应用发布到手机
node push.mjs brief 2026-01-01.json    # 推一期早报
node push.mjs flash flash.json         # 推快讯
node push.mjs recent 168               # 最近一周推过什么，用来去重
node push.mjs feedback                 # 用户点过的「感兴趣 / 不感兴趣」
```

想每天自动推，就在你的 Agent 里建一个定时任务，把下面这段发给它（路径换成你的）：

> 做今天的国内新闻早报，推送到我手机的掌盒。先读 `server/examples/daily-news/README.md` 并照做：运行 `node push.mjs recent 168` 和 `node push.mjs feedback`，从国内媒体收集过去 24 小时的国内新闻，选 6–10 条写成 JSON，再运行 `node push.mjs brief <文件>`。报错就改好再推。

## 给 Agent 的采编要求

- 只收国内发生的新闻，只从国内媒体和政府网站取材，例如[中国新闻网](https://www.chinanews.com.cn/)、[央视网](https://news.cctv.com/)、[新华网](https://www.news.cn/)、[中国政府网](https://www.gov.cn/)。遵守网站的 robots.txt，不要高频抓取。
- 只写在页面上真实读到的内容，不编细节、数字和引语；只看到标题就写明“目前仅见标题报道”。
- 用自己的话概括，不照抄原文，`source` 和 `url` 写清出处。
- 已经推过的不重复推，有新进展才再推，并沿用原来的 `topic`。

## 数据格式

早报是 `{ "date": "2026-01-01", "headline": "一句话概括今天最重要的几件事", "items": [ 新闻 ] }`，快讯是 `{ "items": [ 新闻 ] }`。每条新闻：

```json
{
  "title": "标题，30 字以内",
  "summary": "一两句话摘要，显示在列表里",
  "detail": "详情正文，段落之间用 \n 分隔",
  "source": "媒体名",
  "url": "原文链接",
  "image": "配图链接（可选）",
  "views": [{ "who": "谁", "says": "怎么说（可选）" }],
  "why": "为什么重要（可选）",
  "tag": "2–4 字分类（可选）",
  "topic": "持续发展的事件名，16 字以内（可选）"
}
```

## 注意

这个示例供个人自用。在中国境内面向公众提供互联网新闻信息服务需要取得许可，转载新闻也要遵守版权规定，请不要直接拿它对外运营。
