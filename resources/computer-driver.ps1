# VeyraWorker 电脑控制驱动（Windows 原生）
#
# 按 CUA 的动作语义实现：截图 -> 动作 -> 再截图验证。
# 不依赖 Electron：截图走 .NET 的 CopyFromScreen，输入走 SendInput / user32。
#
# 用法：powershell -NoProfile -File computer-driver.ps1 -Action screenshot
#       powershell -NoProfile -File computer-driver.ps1 -Action click -X 100 -Y 200
#
# 输出：一行 JSON（stdout），Rust/Node 侧解析。

param(
  [Parameter(Mandatory = $true)][string]$Action,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$ToX = 0,
  [int]$ToY = 0,
  [string]$Button = "left",
  [int]$Clicks = 1,
  [string]$Text = "",
  [string]$Key = "",
  [string]$Direction = "down",
  [int]$Amount = 3,
  [long]$Hwnd = 0,
  [int]$Ms = 500,
  [string]$Path = "",
  [switch]$Background
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class VW {
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr p);

  public const uint LDOWN = 0x0002, LUP = 0x0004, RDOWN = 0x0008, RUP = 0x0010;
  public const uint MDOWN = 0x0020, MUP = 0x0040, WHEEL = 0x0800;
  public const uint KEYUP = 0x0002;

  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Click(string button, int clicks) {
    for (int i = 0; i < clicks; i++) {
      if (button == "right") { mouse_event(RDOWN, 0, 0, 0, IntPtr.Zero); mouse_event(RUP, 0, 0, 0, IntPtr.Zero); }
      else if (button == "middle") { mouse_event(MDOWN, 0, 0, 0, IntPtr.Zero); mouse_event(MUP, 0, 0, 0, IntPtr.Zero); }
      else { mouse_event(LDOWN, 0, 0, 0, IntPtr.Zero); mouse_event(LUP, 0, 0, 0, IntPtr.Zero); }
    }
  }
  public static void Wheel(int delta) { mouse_event(WHEEL, 0, 0, (uint)delta, IntPtr.Zero); }
  public static void KeyTap(byte vk) { keybd_event(vk, 0, 0, IntPtr.Zero); keybd_event(vk, 0, KEYUP, IntPtr.Zero); }
}
"@

function Out-Json($obj) {
  $obj | ConvertTo-Json -Depth 6 -Compress
}

# ---- 动作 ----

switch ($Action) {
  "screenshot" {
    $screens = [System.Windows.Forms.Screen]::AllScreens
    $primary = [System.Windows.Forms.Screen]::PrimaryScreen
    $b = $primary.Bounds

    # 后台模式：CopyFromScreen 是 GDI 位图拷贝，不激活任何窗口、不改变焦点，
    # 用户正在打字/玩游戏都不会被打断（这正是 CUA 的核心体验）。
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    $g.Dispose()

    $outPath = if ($Path) { $Path } else {
      [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "vw-shot-" + [guid]::NewGuid().ToString("N") + ".png")
    }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()

    # 读回文件转 base64：agent 的 ToolImage 要的是 data，不是 path
    $bytes = [System.IO.File]::ReadAllBytes($outPath)
    $b64 = [Convert]::ToBase64String($bytes)

    Out-Json @{
      ok = $true
      path = $outPath
      data = $b64
      width = $b.Width
      height = $b.Height
      displayCount = $screens.Count
      background = [bool]$Background
      displays = @($screens | ForEach-Object {
        @{ index = $screens.IndexOf($_); primary = ($_ -eq $primary); width = $_.Bounds.Width; height = $_.Bounds.Height }
      })
    }
  }

  "move" {
    [VW]::Move($X, $Y)
    Out-Json @{ ok = $true; x = $X; y = $Y }
  }

  "click" {
    [VW]::Move($X, $Y)
    Start-Sleep -Milliseconds 60
    [VW]::Click($Button, $Clicks)
    Out-Json @{ ok = $true; x = $X; y = $Y; button = $Button; clicks = $Clicks }
  }

  "drag" {
    [VW]::Move($X, $Y)
    Start-Sleep -Milliseconds 80
    [VW]::mouse_event([VW]::LDOWN, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    [VW]::Move($ToX, $ToY)
    Start-Sleep -Milliseconds 120
    [VW]::mouse_event([VW]::LUP, 0, 0, 0, [IntPtr]::Zero)
    Out-Json @{ ok = $true; fromX = $X; fromY = $Y; toX = $ToX; toY = $ToY }
  }

  "scroll" {
    if ($X -ne 0 -or $Y -ne 0) { [VW]::Move($X, $Y) }
    $delta = if ($Direction -eq "up") { 120 * $Amount } else { -120 * $Amount }
    [VW]::Wheel($delta)
    Out-Json @{ ok = $true; direction = $Direction; amount = $Amount }
  }

  "key" {
    # 支持 "ctrl+c" 这种组合
    $parts = $Key.ToLower().Split("+")
    $mods = @()
    $main = $parts[-1]
    foreach ($p in $parts[0..([Math]::Max(0, $parts.Length - 2))]) { if ($p) { $mods += $p } }

    $vkMap = @{
      "ctrl" = 0x11; "control" = 0x11; "shift" = 0x10; "alt" = 0x12; "win" = 0x5B
      "enter" = 0x0D; "return" = 0x0D; "tab" = 0x09; "escape" = 0x1B; "esc" = 0x1B
      "space" = 0x20; "backspace" = 0x08; "delete" = 0x2E; "del" = 0x2E
      "up" = 0x26; "down" = 0x28; "left" = 0x25; "right" = 0x27
      "home" = 0x24; "end" = 0x23; "pageup" = 0x21; "pagedown" = 0x22
      "f1" = 0x70; "f2" = 0x71; "f3" = 0x72; "f4" = 0x73; "f5" = 0x74; "f6" = 0x75
      "f7" = 0x76; "f8" = 0x77; "f9" = 0x78; "f10" = 0x79; "f11" = 0x7A; "f12" = 0x7B
    }
    $vk = if ($vkMap.ContainsKey($main)) { $vkMap[$main] }
          elseif ($main.Length -eq 1) { [int][char]$main.ToUpper() }
          else { 0 }

    if ($vk -eq 0) { Out-Json @{ ok = $false; error = "unknown key: $Key" }; break }

    foreach ($m in $mods) { if ($vkMap.ContainsKey($m)) { [VW]::keybd_event($vkMap[$m], 0, 0, [IntPtr]::Zero) } }
    [VW]::KeyTap([byte]$vk)
    foreach ($m in $mods) { if ($vkMap.ContainsKey($m)) { [VW]::keybd_event($vkMap[$m], 0, [VW]::KEYUP, [IntPtr]::Zero) } }
    Out-Json @{ ok = $true; key = $Key }
  }

  "type" {
    # 非 ASCII 用剪贴板粘贴，避免 SendKeys 丢字
    $isAscii = $Text -match '^[\x00-\x7F]*$'
    if ($isAscii) {
      [System.Windows.Forms.SendKeys]::SendWait($Text -replace '([+^%~(){}\[\]])', '{$1}')
    } else {
      Set-Clipboard -Value $Text
      Start-Sleep -Milliseconds 120
      [VW]::keybd_event(0x11, 0, 0, [IntPtr]::Zero)
      [VW]::KeyTap(0x56)
      [VW]::keybd_event(0x11, 0, [VW]::KEYUP, [IntPtr]::Zero)
    }
    Out-Json @{ ok = $true; length = $Text.Length }
  }

  "windows" {
    $list = New-Object System.Collections.ArrayList
    $cb = [VW+EnumProc]{
      param($h, $p)
      if ([VW]::IsWindowVisible($h)) {
        $sb = New-Object System.Text.StringBuilder 512
        [void][VW]::GetWindowTextW($h, $sb, 512)
        $title = $sb.ToString()
        if ($title.Trim()) {
          $pid = 0
          [void][VW]::GetWindowThreadProcessId($h, [ref]$pid)
          $proc = try { (Get-Process -Id $pid -ErrorAction SilentlyContinue).ProcessName } catch { "" }
          [void]$list.Add(@{ hwnd = [long]$h; title = $title; process = $proc })
        }
      }
      return $true
    }
    [void][VW]::EnumWindows($cb, [IntPtr]::Zero)
    Out-Json @{ ok = $true; windows = @($list) }
  }

  "activate" {
    $h = [IntPtr]$Hwnd
    if ($h -eq [IntPtr]::Zero) { Out-Json @{ ok = $false; error = "hwnd required" }; break }
    [void][VW]::ShowWindow($h, 9)
    $ok = [VW]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 300
    Out-Json @{ ok = $ok; hwnd = $Hwnd }
  }

  "clipboard_get" {
    Out-Json @{ ok = $true; text = (Get-Clipboard -Raw) }
  }

  "clipboard_set" {
    Set-Clipboard -Value $Text
    Out-Json @{ ok = $true }
  }

  "wait" {
    Start-Sleep -Milliseconds $Ms
    Out-Json @{ ok = $true; ms = $Ms }
  }

  "status" {
    $screens = [System.Windows.Forms.Screen]::AllScreens
    Out-Json @{
      ok = $true
      primaryWidth = [VW]::GetSystemMetrics(0)
      primaryHeight = [VW]::GetSystemMetrics(1)
      displayCount = $screens.Count
    }
  }

  default {
    Out-Json @{ ok = $false; error = "unknown action: $Action" }
  }
}
