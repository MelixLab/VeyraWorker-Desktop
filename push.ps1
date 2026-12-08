# 推送 VeyraWorker 到 GitHub
#
# 前置：先打开 FlClash 并启用代理（系统代理或 TUN 模式），
# 让 127.0.0.1:7890 真的在监听。脚本会先探测端口再推。
$ErrorActionPreference = 'Stop'
$repo = 'C:\Users\MEMZ-UAC\Desktop\VeyraWork\meowcode-tauri'
$proxy = 'http://127.0.0.1:7890'

Write-Output '=== 1. 探测代理 ==='
$open = Test-NetConnection -ComputerName '127.0.0.1' -Port 7890 -WarningAction SilentlyContinue -InformationLevel Quiet
if (-not $open) {
  Write-Output '代理 127.0.0.1:7890 没开。'
  Write-Output '请打开 FlClash 启用代理后重跑本脚本。'
  exit 1
}
Write-Output '代理可用'

Write-Output ''
Write-Output '=== 2. 探测 GitHub ==='
$env:HTTPS_PROXY = $proxy
$env:HTTP_PROXY = $proxy
git -C $repo -c http.proxy=$proxy ls-remote --heads origin 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Output 'GitHub 仍然连不上（代理可能没生效，或节点被墙）'
  exit 1
}
Write-Output 'GitHub 可达'

Write-Output ''
Write-Output '=== 3. 推送 ==='
Write-Output '首次推送会弹浏览器授权，登录 MelixLab 账号并同意即可。'
git -C $repo -c http.proxy=$proxy push -u origin master

if ($LASTEXITCODE -eq 0) {
  Write-Output ''
  Write-Output '推送成功：https://github.com/MelixLab/VeyraWorker'
} else {
  Write-Output ''
  Write-Output '推送失败，把上面的错误发我。'
}
