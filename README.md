# 掌盒 PocketBox

手机上的小应用容器。你在电脑上对**豆包工作**、**WorkBuddy** 这类 AI Agent 说一句「给我做个喝水提醒」，它通过 MCP 把做好的小应用发到你手机上，点开就能用，改一句就自动更新。

*PocketBox is a self-hosted container app for your phone. Your own AI agent builds single-file HTML mini apps and publishes them to it over MCP. The UI and docs are in Chinese.*

<p>
  <img src="docs/images/home.jpg" width="200" alt="手机桌面">
  <img src="docs/images/water.jpg" width="200" alt="喝水打卡">
  <img src="docs/images/board.jpg" width="200" alt="今日看板">
  <img src="docs/images/news.jpg" width="200" alt="每日新闻">
</p>

## 安装：让你的 Agent 来装

把这句话发给豆包工作（选「本地电脑」）或 WorkBuddy：

```text
帮我在这台电脑上安装掌盒，照这个说明做：https://github.com/ffgfh4536/pocketbox/blob/main/AGENTS.md
```

它装好后会打开一个二维码页面，**手机扫一下就能用**，不需要手机号和验证码。不用装数据库，不用 Docker，也不用买服务器。用 WorkBuddy 的话，连接也会一起配好。

想自己动手也只有两步（需要 [Node.js](https://nodejs.org/zh-cn/download) 22.13 以上）：

```bash
git clone --depth 1 https://github.com/ffgfh4536/pocketbox.git && cd pocketbox
node server/scripts/setup.js --workbuddy
```

没装 WorkBuddy 就去掉 `--workbuddy`。详细用法见 [使用说明](docs/使用说明.md)。

```
豆包工作 / WorkBuddy ──MCP（个人密钥）──▶ 掌盒服务（你的电脑）◀── 手机（安卓 App 或浏览器）
```

> 这是一次性公开的个人项目，不保证持续维护，也不提供公共服务器，需要自己部署。

## 有什么

- **小应用**：单文件 HTML，在沙箱 iframe 里运行，通过 `window.pb` 使用存储、通知、定时提醒、拍照、定位、震动、联网等能力。接口说明见 [SKILL.md](server/skill/pocketbox/SKILL.md)。
- **MCP 接口**：发布、修改、读写小应用数据、推送通知、版本回滚。
- **手机桌面卡片**：不用打开 App，在安卓桌面上就能看到数字、进度或列表，例如今天喝了多少水、还有哪些待办、新闻头条；点一下进入小应用。内容可以由 Agent 随时更新，也能把小应用单独放成桌面图标。
- **小应用桌面**：长按拖动、文件夹、历史版本。
- **对 Agent 说**：人不在电脑前，也能在手机上提需求，电脑助手唤起你电脑上的 WorkBuddy 去做；也可以接 DeepSeek 等 OpenAI 兼容接口，由服务器直接做。
- **每日新闻**（示例）：你的 Agent 每天整理国内新闻早报推到手机，推送脚本只接受国内媒体的链接。用法见 [daily-news](server/examples/daily-news/README.md)。
- **其他**：在手机上接着聊电脑里的 Claude Code（可选，端到端加密）、多用户、管理后台、分享页和审核、安装包更新、界面热更新。

## 目录

| 目录 | 内容 |
|---|---|
| `server/` | 服务端、手机界面（`public/`）、电脑助手（`helper/`）、给 Agent 用的技能（`skill/`） |
| `app/` | 安卓外壳（Capacitor），界面来自 `server/public` |

## 其他安装方式

一键安装适合自己和家人用。要放在服务器上给更多人用，选下面的方式。

### 用 Docker

适合放在服务器上，自带 MySQL。装好 [Docker](https://docs.docker.com/get-started/get-docker/)，在仓库目录运行：

```bash
docker compose up -d
```

浏览器打开 `http://localhost:3700`，用手机号登录。没配短信时，用 `docker compose logs pocketbox` 看验证码。数据库已经包含在内，不用另装。

- 改配置：把 `pocketbox.env.example` 复制成 `pocketbox.env`，填好后再运行一次 `docker compose up -d`。数据库地址和端口以 `docker-compose.yml` 为准。
- 更新：`git pull` 后运行 `docker compose up -d --build`。
- 管理命令：`docker compose exec pocketbox node scripts/admin.js users`。
- 停止用 `docker compose down`，数据会保留。**加上 `-v` 会把数据全部删掉。**
- Docker 开放的端口可能绕过服务器自带的防火墙。放在公网机器上时，先在云平台的安全组里限制 3700 端口，配好 HTTPS 再开放。

### 自己启动，或改用 MySQL

```bash
cd server
npm ci
npm start
```

默认用内置数据库，数据在 `server/data/`，备份时先停止服务，再复制整个目录。浏览器打开 `http://localhost:3700`，用手机号登录，没配短信时验证码打印在窗口里。

用户多时换成 MySQL 8（表会自动建好，内置数据库里的旧数据不会自动搬过去）：

```sql
CREATE DATABASE pocketbox CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'pocketbox'@'127.0.0.1' IDENTIFIED BY '改成你的密码';
GRANT ALL ON pocketbox.* TO 'pocketbox'@'127.0.0.1';
```

然后把 `pocketbox.env.example` 复制成 `pocketbox.env`，填好 `PB_DB_URL`。

## 接入你的 Agent

登录后在「我的」页面点「显示密钥」再「复制配置」。**密钥等于你的账号，不要发给别人。**

| Agent | 怎么接 |
|---|---|
| 豆包工作 | 新建自定义连接器，选 HTTP，填服务地址和密钥。[步骤](docs/使用说明.md#豆包工作) |
| WorkBuddy | 把复制的配置粘贴到自定义 MCP，再点「信任」。[步骤](docs/使用说明.md#workbuddy) |
| Cursor、Claude Code 等 | 任何支持 MCP 的 Agent 都行。[步骤](docs/使用说明.md#其他-agent) |

地址是 `<服务地址>/mcp`，密钥放在请求头 `Authorization: Bearer <密钥>` 或 `x-pb-key: <密钥>` 里。只支持本地命令的 Agent 用转接器 `server/scripts/stdio-bridge.js`，见[用本地命令连接](docs/使用说明.md#用本地命令连接)。

## 电脑助手（可选，Windows）

把 `server/helper/config.example.json` 复制成同目录的 `config.json`，填服务地址和 MCP 密钥，然后运行 `node server/helper/helper.js`。

- 开机自启：`powershell -ExecutionPolicy Bypass -File server\helper\install.ps1`，加 `-Uninstall` 卸载。
- 电脑 Claude：把 `claude.enabled` 改成 `true`，本机要装好并登录 Claude Code，重新运行电脑助手后手机上会自动出现「电脑 Claude」；再运行 `node server/helper/helper.js --pair` 拿配对码在手机上配对。**配对后，手机上的操作等于你在电脑上用 Claude Code，配对码不要给别人。**

## 打安卓包

需要 JDK 21 和安卓 SDK（设置 `JAVA_HOME`、`ANDROID_HOME`）。

```bash
cd app
npm ci
PB_API_BASE=https://box.example.com npm run apk       # 调试包
PB_API_BASE=https://box.example.com npm run release   # 正式包
```

- 服务器只有 http 时，先把它的地址加进 `app/android/app/src/main/res/xml/network_security_config.xml`。
- 正式包要自己的签名：在 `app/release-signing/keystore.properties` 里写 `storeFile`（相对 `app/android/app/` 或绝对路径）、`storePassword`、`keyAlias`、`keyPassword`。这个目录不进版本库，请另外备份。
- 要发给别人用，请改成你自己的包名：`app/capacitor.config.json` 和 `app/android/app/build.gradle` 里的 `cn.zhanghe.app`。
- 发新版：`server/scripts/publish-apk.sh`、`server/scripts/publish-ui.sh`，用法见文件开头。

## 配置

全部写在 `pocketbox.env`，说明见 [pocketbox.env.example](pocketbox.env.example)。管理命令见 `server/scripts/admin.js` 开头，例如 `node scripts/admin.js users`。

## 安全

- 给别人用之前**必须配 HTTPS**，否则验证码和登录令牌是明文传输。
- 小应用跑在没有 `allow-same-origin` 的沙箱里，拿不到登录会话和其他小应用的数据。
- `pb.fetch` 由服务器转发，只放行公网地址，拒绝内网、本机和云服务器元数据地址（见 `server/lib/netguard.js`）。
- 登录令牌在服务器上只存 SHA-256；MCP 密钥等同于账号，泄露后在「我的」页面重置。
- `terms.html` 和 `privacy.html` 是草稿，对外提供服务前要自己补全并请人审核。
- 发现安全问题，请用 GitHub 的私密漏洞报告（Security → Report a vulnerability），不要公开发 Issue。

## 测试

```bash
cd server
PB_TEST_DB_URL=mysql://用户:密码@127.0.0.1:3306/ npm test
```

账号要有建库、删库权限。每次测试新建 `pbtest_` 开头的临时库，测完删掉。推送到 GitHub 后会自动跑同样的测试，外加从零启动 Docker 的测试。

## 协议

[AGPL-3.0](LICENSE)。可以自由使用、修改和商用；如果你修改后对外提供网络服务，需要向用户公开修改后的源代码。
