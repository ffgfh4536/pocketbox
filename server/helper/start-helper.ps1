# 掌盒电脑助手启动脚本（开机自启时调用）：助手意外退出会自动重启
$dir = $PSScriptRoot
# 一键安装时会把 Node 的完整路径写进配置；没写就用系统里的 node
$node = (Get-Content (Join-Path $dir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json).node
if (-not $node) { $node = 'node' }
while ($true) {
  & $node (Join-Path $dir 'helper.js')
  Start-Sleep -Seconds 10
}
