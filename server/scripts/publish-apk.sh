#!/usr/bin/env bash
# 把打好的正式包上传到服务器并发布为最新版本，已安装的 App 打开时会提示更新。
# 用法（在 server 目录运行）：
#   PB_SSH=user@服务器 PB_REMOTE_DIR=/srv/pocketbox/server bash scripts/publish-apk.sh 1.0.1 "更新说明" [--force]
# 版本号数字（versionCode）自动从 app/android/app/build.gradle 读取。
set -euo pipefail
: "${PB_SSH:?请设置 PB_SSH，如 user@example.com}" "${PB_REMOTE_DIR:?请设置 PB_REMOTE_DIR（服务器上的 server 目录）}"
NAME=${1:?请给出版本名，如 1.0.1}
NOTES=${2:-修复问题，提升体验}
FORCE=${3:-}
[ -z "$FORCE" ] || [ "$FORCE" = --force ] || { echo "第三个参数只能是 --force"; exit 1; }
APK="../掌盒-v$NAME.apk"
GRADLE=../app/android/app/build.gradle
[ -f "$APK" ] || { echo "找不到 $APK，先在 app 目录运行 npm run release"; exit 1; }
grep -q "versionName \"$NAME\"" "$GRADLE" || { echo "build.gradle 里的版本名不是 $NAME"; exit 1; }
CODE=$(grep -oE 'versionCode [0-9]+' "$GRADLE" | head -1 | grep -oE '[0-9]+')

scp -q "$APK" "$PB_SSH:/tmp/pocketbox-upload.apk"
ssh "$PB_SSH" "cd $(printf %q "$PB_REMOTE_DIR") && node scripts/admin.js release /tmp/pocketbox-upload.apk $CODE $NAME $(printf %q "$NOTES") $FORCE; rm -f /tmp/pocketbox-upload.apk"
