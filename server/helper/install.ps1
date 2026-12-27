# 安装掌盒电脑助手：在「启动」文件夹放一个快捷方式，登录 Windows 后自动在后台运行（不需要管理员权限）。
# 用法：powershell -ExecutionPolicy Bypass -File helper\install.ps1        卸载：加参数 -Uninstall
param([switch]$Uninstall)
$startup = [Environment]::GetFolderPath('Startup', 'Create')
$lnk = Join-Path $startup 'PocketBox Helper.lnk'
if ($Uninstall) {
  Remove-Item $lnk -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains((Join-Path $PSScriptRoot 'helper.js')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains((Join-Path $PSScriptRoot 'start-helper.ps1')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  '已卸载掌盒电脑助手'
  return
}
if (-not (Test-Path (Join-Path $PSScriptRoot 'config.json'))) { throw '缺少 helper\config.json（服务器地址和 MCP 密钥）' }
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($lnk)
$s.TargetPath = (Get-Command powershell.exe).Source
$s.Arguments = "-WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'start-helper.ps1')`""
$s.WorkingDirectory = $PSScriptRoot
$s.WindowStyle = 7
$s.Description = '掌盒电脑助手：把手机上的需求交给电脑上的 Agent'
$s.Save()
# 现在就启动一次，不用等重新登录
Start-Process -FilePath $s.TargetPath -ArgumentList $s.Arguments -WindowStyle Hidden
"已安装：$lnk"
