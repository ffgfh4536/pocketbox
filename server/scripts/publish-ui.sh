#!/usr/bin/env bash
# 发布界面热更新：只改了 public/ 下的界面时用它，用户不用重装安装包，下次打开掌盒自动生效。
# 用法（在 server 目录运行，需要 python3 打 zip 包）：
#   PB_API_BASE=https://box.example.com PB_SSH=user@服务器 PB_REMOTE_DIR=/srv/pocketbox/server bash scripts/publish-ui.sh
# 界面用到了新的原生能力（新插件）时，要先发新安装包，并把 ui-version.json 里的 minNative 改成那个安装包的版本号。
set -euo pipefail
: "${PB_API_BASE:?请设置 PB_API_BASE}" "${PB_SSH:?请设置 PB_SSH，如 user@example.com}" "${PB_REMOTE_DIR:?请设置 PB_REMOTE_DIR（服务器上的 server 目录）}"
PY=$(command -v python3 || command -v python)
node -e 'const fs=require("fs");const f="ui-version.json";const v=JSON.parse(fs.readFileSync(f,"utf8"));v.version++;fs.writeFileSync(f,JSON.stringify(v,null,2)+"\n")'
VER=$(node -p 'JSON.parse(require("fs").readFileSync("ui-version.json","utf8")).version')
MIN=$(node -p 'JSON.parse(require("fs").readFileSync("ui-version.json","utf8")).minNative')
OUT=$(mktemp -d)
PB_UI_OUT="$OUT/ui" node ../app/build-www.js
"$PY" -c "import shutil,sys; shutil.make_archive(sys.argv[1], 'zip', sys.argv[2])" "$OUT/ui-$VER" "$OUT/ui"

scp -q "$OUT/ui-$VER.zip" "$PB_SSH:/tmp/pocketbox-ui.zip"
ssh "$PB_SSH" "cd $(printf %q "$PB_REMOTE_DIR") && node scripts/admin.js release-ui /tmp/pocketbox-ui.zip $VER $MIN; rm -f /tmp/pocketbox-ui.zip"
rm -rf "$OUT"
