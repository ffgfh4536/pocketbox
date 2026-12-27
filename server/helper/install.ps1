# 安装掌盒电脑助手：在「启动」文件夹放一个快捷方式，登录 Windows 后自动在后台运行（不需要管理员权限）。
# 用法：powershell -ExecutionPolicy Bypass -File helper\install.ps1        卸载：加参数 -Uninstall
param([switch]$Uninstall)
$startup = [Environment]::GetFolderPath('Startup', 'Create')
$lnk = Join-Path $startup 'PocketBox Helper.lnk'
# 快捷方式在非中文的 Windows 上存不了中文，所以路径里的特殊字符写成 \u638c 这样，运行时再还原
$script = Join-Path $PSScriptRoot 'start-helper.ps1'
$escaped = -join ($script.ToCharArray() | ForEach-Object { if ("$_" -match '[A-Za-z0-9 ._:-]') { "$_" } else { '\u{0:x4}' -f [int]$_ } })
if ($Uninstall) {
  Remove-Item $lnk -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains((Join-Path $PSScriptRoot 'helper.js')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($script) -or $_.CommandLine.Contains($escaped)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  '已卸载掌盒电脑助手'
  return
}
if (-not (Test-Path (Join-Path $PSScriptRoot 'config.json'))) { throw '缺少 helper\config.json（服务器地址和 MCP 密钥）' }
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($lnk)
$s.TargetPath = (Get-Command powershell.exe).Source
$s.Arguments = "-WindowStyle Hidden -ExecutionPolicy Bypass -Command `"& ([regex]::Unescape('$escaped'))`""
$s.WindowStyle = 7
$s.Description = 'PocketBox Helper'
$s.Save()
# 现在就启动一次，不用等重新登录
Start-Process -FilePath $s.TargetPath -ArgumentList $s.Arguments -WindowStyle Hidden
"已安装：$lnk"
