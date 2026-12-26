# 掌盒电脑助手启动脚本（开机自启时调用）：助手意外退出会自动重启
$dir = $PSScriptRoot
while ($true) {
  & node (Join-Path $dir 'helper.js')
  Start-Sleep -Seconds 10
}
