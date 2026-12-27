# 给 AI Agent：安装掌盒

用户让你安装掌盒时，照这里做。全程不需要管理员权限，不用装数据库，也不用 Docker。做完把二维码页面交给用户，不要让用户自己敲命令。

## 安装

1. 检查 Node.js：`node -v` 要 22.13 以上。没有或太旧就装 LTS 版，装之前先告诉用户。Windows 用 `winget install OpenJS.NodeJS.LTS`，Mac 用 `brew install node`，也可以从 https://nodejs.org/zh-cn/download 下载。装完要新开一个终端。
2. 把仓库放到用户目录下一个长期保留的位置，例如 `~/pocketbox`（不要放临时目录，服务以后一直从这里运行）：

   ```bash
   git clone --depth 1 https://github.com/ffgfh4536/pocketbox.git
   ```

   没有 git，或者克隆超过一分钟没反应或报连接错误（国内连 GitHub 时好时坏），就停掉它，改下 https://codeload.github.com/ffgfh4536/pocketbox/zip/refs/heads/main（zip 压缩包，约 1 MB），解压后把里面的 `pocketbox-main` 改名放到上面的位置。目标文件夹已经存在时先看里面是什么，不要直接覆盖或删除。
3. 在仓库目录运行安装脚本：

   ```bash
   node server/scripts/setup.js
   ```

   **你是 WorkBuddy，或者用户要接 WorkBuddy，就加上 `--workbuddy`**。脚本会下载依赖、在后台启动服务、设成开机自启，最后打开一个二维码页面。第一次一般一两分钟，电脑忙或网慢时更久，运行这条命令的超时请设到 10 分钟；中途被打断就再运行一次，不会重复安装。

## 装完告诉用户

- 手机和电脑连同一个 Wi-Fi，用手机相机或浏览器扫电脑上刚打开的二维码，扫完就登录好了，不需要手机号和验证码。不方便扫码就输入页面上的 8 位配对码。页面没有自动打开的话，把脚本输出的文件路径给用户。
- Windows 弹出防火墙提示时选「允许」，否则手机打不开。
- WorkBuddy：在「连接器」里找到 `pocketbox` 点「信任」，看不到就重启 WorkBuddy。
- 豆包工作：照二维码页面第 2 步填自定义连接器。你没法替用户填，也不要去读页面里的密钥和配对码。
- 告诉用户装了什么：一个开机自启的后台服务；加了 `--workbuddy` 的话，还改了 `~/.workbuddy/mcp.json`（原文件有备份），Windows 上另有一个开机自启的电脑助手。

## 其他命令

| 用途 | 命令 |
|---|---|
| 二维码过期，或换一台手机 | `node server/scripts/setup.js --link` |
| 给家里其他人开账号 | `node server/scripts/setup.js --add 名字` |
| 更新 | `git pull` 后再运行一次安装命令；当初下的是压缩包，就重新下载，解压覆盖原文件夹（数据不受影响）再运行 |
| 看有没有在运行 | `node server/scripts/setup.js --status` |
| 停止 | `node server/scripts/setup.js --stop` |
| 卸载（数据保留） | `node server/scripts/setup.js --uninstall` |

## 注意

- 不要把 `pocketbox.env`、`server/data/` 里的内容和 MCP 密钥发到对话里或传到网上，也不要去读 `~/.workbuddy/mcp.json`，里面有密钥，脚本会自己处理。
- 不要替用户把 3700 端口开放到公网。用户想在外面用，看[使用说明](docs/使用说明.md#在外面也能用)。
- 出错先看 `server/data/server.log`。

## 改这个仓库的代码

测试在 `server` 目录运行：`npm run test:lite`（内置数据库，什么都不用准备）；`npm test` 用 MySQL。写小应用的方法见 [SKILL.md](server/skill/pocketbox/SKILL.md)。
