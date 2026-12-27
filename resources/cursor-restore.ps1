param([int]$WaitPid)

# 看门狗：等 overlay 退出后，无论如何都把系统光标恢复回来，
# 避免 overlay 被强杀后用户的光标一直是空白的。
try { Wait-Process -Id $WaitPid -Timeout 86400 -ErrorAction SilentlyContinue } catch { }

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class RestoreCursors {
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, IntPtr pv, uint winIni);
}
'@

[void][RestoreCursors]::SystemParametersInfo(0x0057, 0, [IntPtr]::Zero, 0x02)
Write-Output "cursors restored"
