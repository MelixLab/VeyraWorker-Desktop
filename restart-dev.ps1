# Restart the VeyraWorker DEVELOPMENT instance (target\debug\meowcode.exe).
#
# NEVER touches app.exe: that is the VeyraWorker host process running this very
# agent, and killing it would kill the session.
$ErrorActionPreference = 'Stop'

$root = 'C:\Users\MEMZ-UAC\Desktop\VeyraWork\meowcode-tauri'
$exe = Join-Path $root 'src-tauri\target\debug\meowcode.exe'
$dist = Join-Path $root 'dist'

if (-not (Test-Path $exe)) { Write-Output "MISSING exe: $exe"; exit 1 }
if (-not (Test-Path (Join-Path $dist 'server\server.js'))) { Write-Output "MISSING dist/server/server.js"; exit 1 }

# Kill only the dev instance.
Get-Process meowcode -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Output ("stopping dev instance pid=" + $_.Id)
  try { $_.Kill() } catch { }
}
Start-Sleep -Seconds 2

$env:MEOWCODE_DIST_DIR = $dist
$p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -PassThru
Write-Output ("started pid=" + $p.Id + "  MEOWCODE_DIST_DIR=" + $env:MEOWCODE_DIST_DIR)

Start-Sleep -Seconds 7
$now = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
if ($null -eq $now) {
  Write-Output "PROCESS DIED during startup"
  exit 1
}
Write-Output ("alive pid=" + $now.Id + " title=" + $now.MainWindowTitle)
