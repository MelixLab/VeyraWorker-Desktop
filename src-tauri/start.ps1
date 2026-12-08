$env:MEOWCODE_DIST_DIR = "C:\Users\MEMZ-UAC\Desktop\VeyraWork\meowcode-tauri\dist"
$p = Start-Process -FilePath ".\target\debug\meowcode.exe" -PassThru -RedirectStandardError "app.err" -RedirectStandardOutput "app.out"
Start-Sleep -Seconds 14
$p.Refresh()
Write-Output ("exited=" + $p.HasExited + " pid=" + $p.Id + " title=[" + $p.MainWindowTitle + "]")
Write-Output "--- stderr ---"
Get-Content "app.err" -ErrorAction SilentlyContinue | Select-Object -First 12
