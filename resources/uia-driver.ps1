# VeyraWorker Windows driver: UIA tree + window screenshot + background input.
#
# Mirrors the contract shape of trycua/cua's cua-driver:
#   - get_window_state: one call returns window meta + UIA node list
#   - act: click / set_value / toggle / select / focus by element index (UIA first)
#   - type / keys / scroll with delivery_mode = background | foreground
#   - background is the default: UIA + PostMessage, never steals foreground.
#     When the target cannot take background input we return background_unavailable
#     so the caller can decide whether to pay the foreground cost.
#
# Output: one JSON line on stdout.

param(
  [string]$Action = "",
  [string]$Window = "",
  [int]$Index = -1,
  [string]$Kind = "invoke",
  [string]$Value = "",
  [string]$Keys = "",
  [int]$X = -1,
  [int]$Y = -1,
  [int]$Limit = 200,
  [string]$Delivery = "background",
  [switch]$Foreground,
  [string]$Button = "left",
  [int]$X2 = -1,
  [int]$Y2 = -1,
  [int]$Delta = 0,
  [string]$Mode = "get",
  [switch]$WithImage,
  [string]$ShotPath = "",
  [switch]$Serve
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

# This machine runs 1920x1080 at 125%. A DPI-unaware process sees a virtualised
# 1536x864 and Windows rescales every coordinate we hand it, so UIA rectangles
# stop lining up with real screen pixels and clicks land off target. Become
# per-monitor DPI aware before touching any UIA or window API.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiFix {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
"@
try { [void][DpiFix]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch { }
try { [void][DpiFix]::SetProcessDPIAware() } catch { }


Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
  // Foreground-steal shield: a DISABLED top-level window cannot be raised by an
  // explicit SetForegroundWindow, but UIA patterns still land because they are
  // delivered over the kernel accessibility channel, not the input queue.
  [DllImport("user32.dll")] public static extern bool EnableWindow(IntPtr h, bool enable);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  public const uint WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202;
  public const uint GA_ROOT = 2;

  public const uint ME_LDOWN = 0x0002, ME_LUP = 0x0004;
  public const uint ME_RDOWN = 0x0008, ME_RUP = 0x0010;
  public const uint ME_MDOWN = 0x0020, ME_MUP = 0x0040;
  public const uint ME_WHEEL = 0x0800;
  public static void Wheel(int delta) {
    mouse_event(ME_WHEEL, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
  }
}
"@

function Emit($obj) {
  $script:Result = $obj
  if (-not $Serve) { $obj | ConvertTo-Json -Depth 8 -Compress }
}

# Cached UIA elements from the latest state request: act() reuses them instead
# of walking the whole tree a second time (both faster and less index drift).
$script:UiaCache = @{ hwnd = [IntPtr]::Zero; nodes = @(); at = Get-Date }

# ---------------------------------------------------------------------------
# Foreground takeover (Codex-style): really focus the window, then inject real
# mouse / keyboard input. AttachThreadInput is what makes SetForegroundWindow
# stick while our PowerShell thread is not the active one.
# ---------------------------------------------------------------------------
function Force-Foreground([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return }
  if ([W]::GetForegroundWindow() -eq $h) { return }
  $tid = [W]::GetCurrentThreadId()
  $targetPid = 0
  $tidT = [W]::GetWindowThreadProcessId($h, [ref]$targetPid)
  $attached = $false
  try {
    if ($tidT -ne 0) { $attached = [W]::AttachThreadInput($tid, $tidT, $true) }
    [void][W]::ShowWindow($h, 9)
    [void][W]::BringWindowToTop($h)
    [void][W]::SetForegroundWindow($h)
  } finally {
    if ($attached) { [void][W]::AttachThreadInput($tid, $tidT, $false) }
  }
  Start-Sleep -Milliseconds 140
}

function Move-Pointer([int]$x, [int]$y) {
  [void][W]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 24
}

function Invoke-RealClick([int]$x, [int]$y, [string]$button) {
  Move-Pointer $x $y
  switch ($button) {
    'right' {
      [W]::mouse_event([W]::ME_RDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 28
      [W]::mouse_event([W]::ME_RUP, 0, 0, 0, [UIntPtr]::Zero)
    }
    'middle' {
      [W]::mouse_event([W]::ME_MDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 28
      [W]::mouse_event([W]::ME_MUP, 0, 0, 0, [UIntPtr]::Zero)
    }
    default {
      [W]::mouse_event([W]::ME_LDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 28
      [W]::mouse_event([W]::ME_LUP, 0, 0, 0, [UIntPtr]::Zero)
    }
  }
}

function Get-WindowCenter([IntPtr]$h) {
  $rect = New-Object W+RECT
  [void][W]::GetWindowRect($h, [ref]$rect)
  return @{
    x = [int](($rect.Left + $rect.Right) / 2)
    y = [int](($rect.Top + $rect.Bottom) / 2)
    w = [int]($rect.Right - $rect.Left)
    h = [int]($rect.Bottom - $rect.Top)
  }
}

# ---------------------------------------------------------------------------
# Foreground-steal shield, ported from cua's crates/platform-windows/src/uia/
# fg_bypass.rs.
#
# UWP / XAML hosts and Chromium/Electron hosts both call SetForegroundWindow on
# themselves while handling a UIA Invoke. WS_EX_NOACTIVATE does not stop an
# explicit self-raise, but a *disabled* top-level window cannot become the
# foreground window at all — while the UIA pattern still lands, because UIA
# travels the kernel accessibility channel rather than the input queue.
#
# So: disable the root HWND, run the activation, re-enable on the way out.
# ---------------------------------------------------------------------------

# Window classes that identify a XAML / WinUI3 / UWP host.
$XAML_HOST_CLASSES = @(
  'ApplicationFrameWindow',
  'WinUIDesktopWin32WindowClass',
  'Windows.UI.Core.CoreWindow',
  'Microsoft.UI.Content.DesktopChildSiteBridge'
)

# Exe basenames that are always XAML hosts.
$XAML_HOST_EXES = @(
  'calculatorapp.exe', 'calc.exe', 'applicationframehost.exe',
  'photos.exe', 'systemsettings.exe'
)

# Basenames that are XAML only on some installs; need corroboration.
$AMBIGUOUS_XAML_HOST_EXES = @('notepad.exe')

function Get-WindowClass([IntPtr]$h) {
  $sb = New-Object System.Text.StringBuilder 256
  $n = [W]::GetClassNameW($h, $sb, 256)
  if ($n -le 0) { return $null }
  return $sb.ToString()
}

function Test-XamlHostClass([string]$cls) {
  return $XAML_HOST_CLASSES -contains $cls
}

function Test-HasXamlDescendant([IntPtr]$h) {
  $found = $false
  $holder = @{ hit = $false }
  $cb = [W+EnumProc]{
    param($child, $p)
    $c = Get-WindowClass $child
    if ($c -and (Test-XamlHostClass $c)) {
      $holder.hit = $true
      return $false
    }
    return $true
  }
  [void][W]::EnumChildWindows($h, $cb, [IntPtr]::Zero)
  return $holder.hit
}

function Get-WindowExeName([IntPtr]$h) {
  $procId = 0
  [void][W]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($procId -eq 0) { return $null }
  try {
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($null -eq $p) { return $null }
    return @{ name = ($p.ProcessName + '.exe').ToLower(); path = $p.Path }
  } catch { return $null }
}

# true when a descendant has a Chromium/Electron class. Tauri and WebView2
# hosts keep a framework-specific top-level class (e.g. "Tauri Window") and put
# the renderer in a Chrome_WidgetWin_* child, so the top-level check alone
# misses them — and those self-foreground on UIA Invoke just like real Chrome.
function Test-HasChromiumDescendant([IntPtr]$h) {
  $holder = @{ hit = $false }
  $cb = [W+EnumProc]{
    param($child, $p)
    $c = Get-WindowClass $child
    if ($c -and ($c.StartsWith('Chrome_WidgetWin_') -or $c.StartsWith('CefBrowser'))) {
      $holder.hit = $true
      return $false
    }
    return $true
  }
  [void][W]::EnumChildWindows($h, $cb, [IntPtr]::Zero)
  return $holder.hit
}

# true when this window self-foregrounds on a UIA activation
function Test-NeedsFgShield([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return $false }

  # Chromium / Electron: Chrome_WidgetWin_* or CefBrowser*
  $cls = Get-WindowClass $h
  if ($cls -and ($cls.StartsWith('Chrome_WidgetWin_') -or $cls.StartsWith('CefBrowser'))) {
    return $true
  }

  # WebView2 / Tauri / Electron host: top-level class is the framework's, the
  # renderer lives in a Chromium child. Same self-foreground behaviour.
  if (Test-HasChromiumDescendant $h) { return $true }

  # XAML host by window class
  if ($cls -and (Test-XamlHostClass $cls)) { return $true }

  # XAML host by process name
  $exe = Get-WindowExeName $h
  if ($null -ne $exe) {
    $base = $exe.name
    if ($XAML_HOST_EXES -contains $base) { return $true }
    if ($AMBIGUOUS_XAML_HOST_EXES -contains $base) {
      $path = if ($exe.path) { $exe.path.ToLower() } else { '' }
      $packaged = $path.Contains('\windowsapps\')
      if ($packaged -or (Test-HasXamlDescendant $h)) { return $true }
    }
  }

  # WinUI3 keeps a plain Win32 top-level and hosts XAML in a child HWND.
  return (Test-HasXamlDescendant $h)
}

# Control types whose primary action is location-independent: Invoke fires
# "the" action of the element, so it does not matter that UIA ignores the
# exact pixel we asked for. Everything else (Pane, Image, Custom, Document,
# Group, ...) must fall through to a posted click or the caller's pixel
# precision is silently thrown away.
$COORD_INDEPENDENT_TYPES = @(
  'Button', 'MenuItem', 'Hyperlink', 'TabItem', 'ListItem',
  'CheckBox', 'RadioButton', 'SplitButton', 'TreeItem'
)

function Test-CoordIndependentAction($el) {
  try {
    $ct = $el.Current.ControlType
    if ($null -eq $ct) { return $false }
    return $COORD_INDEPENDENT_TYPES -contains $ct.ProgrammaticName.Replace('ControlType.', '')
  } catch { return $false }
}

# Run a UIA activation with the foreground-steal shield engaged when needed.
# MEOW_NO_FG_SHIELD=1 disables it, for A/B comparison in tests.
function Invoke-WithFgShield([IntPtr]$hostHwnd, [scriptblock]$action) {
  if ($env:MEOW_NO_FG_SHIELD -eq '1') { return (& $action) }
  $shielded = Test-NeedsFgShield $hostHwnd
  if (-not $shielded) { return (& $action) }

  # Walk up to the root: a child HWND inside a XAML host does not disable
  # cleanly, but the AppFrame root does.
  $root = [W]::GetAncestor($hostHwnd, [W]::GA_ROOT)
  if ($root -eq [IntPtr]::Zero) { $root = $hostHwnd }

  # EnableWindow returns the PREVIOUS enabled state, not success. Track our own
  # flag so the restore below always runs exactly once.
  $wasEnabled = [W]::IsWindowEnabled($root)
  $didDisable = $false
  try {
    if ($wasEnabled) {
      [void][W]::EnableWindow($root, $false)
      $didDisable = $true
    }
    return (& $action)
  } finally {
    if ($didDisable) {
      try { [void][W]::EnableWindow($root, $true) } catch { }
    }
  }
}


function Find-Window([string]$needle) {
  if (-not $needle) { return [IntPtr]::Zero }
  if ($needle -match '^\d+$') { return [IntPtr][long]$needle }

  $found = [IntPtr]::Zero
  $cb = [W+EnumProc]{
    param($h, $p)
    if ([W]::IsWindowVisible($h)) {
      $sb = New-Object System.Text.StringBuilder 512
      [void][W]::GetWindowTextW($h, $sb, 512)
      if ($sb.ToString() -like "*$needle*") {
        $script:found = $h
        return $false
      }
    }
    return $true
  }
  [void][W]::EnumWindows($cb, [IntPtr]::Zero)
  return $script:found
}

function Get-AutomationWindow([IntPtr]$hwnd) {
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]$hwnd)
  return [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
    [System.Windows.Automation.TreeScope]::Children, $cond)
}

# Collect visible named controls in traversal order; index is stable per snapshot.
function Get-Nodes($root, [int]$limit) {
  $nodes = New-Object System.Collections.ArrayList
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

  function Walk($el, $depth) {
    if ($nodes.Count -ge $limit) { return }
    try { if ($el.Current.IsOffscreen) { return } } catch { return }

    $type = ''
    try { $type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.','' } catch {}
    $name = ''
    try { $name = ($el.Current.Name -replace '\s+',' ').Trim() } catch {}
    $aid = ''
    try { $aid = $el.Current.AutomationId } catch {}

    if (($name -or $aid) -and $type) {
      $r = $null
      try {
        $b = $el.Current.BoundingRectangle
        if (-not $b.IsEmpty) {
          $r = @{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
        }
      } catch {}
      [void]$nodes.Add(@{ el = $el; type = $type; name = $name; aid = $aid; rect = $r; depth = $depth })
    }

    $child = $walker.GetFirstChild($el)
    while ($null -ne $child) {
      Walk $child ($depth + 1)
      if ($nodes.Count -ge $limit) { return }
      $child = $walker.GetNextSibling($child)
    }
  }

  Walk $root 0
  return $nodes
}

function Invoke-NodeAction($node, [string]$kind, [string]$value) {
  $el = $node.el
  switch ($kind) {
    'invoke' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $p.Invoke(); return @{ ok = $true; via = 'UIA.Invoke' }
    }
    'toggle' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      $p.Toggle(); return @{ ok = $true; via = 'UIA.Toggle' }
    }
    'select' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      $p.Select(); return @{ ok = $true; via = 'UIA.Select' }
    }
    'focus' {
      $el.SetFocus(); return @{ ok = $true; via = 'UIA.Focus' }
    }
    'set_value' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $p.SetValue($value); return @{ ok = $true; via = 'UIA.SetValue' }
    }
    default {
      return @{ ok = $false; error = "unknown kind: $kind" }
    }
  }
}

# CUA's try_invoke_in_window_at_point: find the SMALLEST Invoke- or
# ExpandCollapse-capable descendant of $root whose bounding rect contains
# ($sx,$sy), and activate it over the accessibility channel.
#
# Differences from a naive FromPoint hit-test:
#   * scans the whole subtree instead of trusting one element (FromPoint often
#     returns a Pane wrapper that has no Invoke pattern),
#   * only accepts control types whose action is coordinate-independent, so a
#     canvas/Pane never swallows a pixel-precise click,
#   * prefers ExpandCollapse over Invoke when both exist (Qt / Win32 menu bar
#     items advertise both and Invoke is a no-op on them),
#   * wraps the activation in the foreground-steal shield.
#
# Returns @{ outcome = 'invoked'|'miss'|'unavailable'; ... }
function Invoke-PointInWindow([IntPtr]$hostHwnd, [int]$sx, [int]$sy) {
  if ($hostHwnd -eq [IntPtr]::Zero) { return @{ outcome = 'unavailable'; reason = 'no-hwnd' } }

  $root = $null
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($hostHwnd) } catch { }
  if ($null -eq $root) { return @{ outcome = 'unavailable'; reason = 'no-element-from-handle' } }

  $all = $null
  try {
    $all = $root.FindAll(
      [System.Windows.Automation.TreeScope]::Subtree,
      [System.Windows.Automation.Condition]::TrueCondition
    )
  } catch { return @{ outcome = 'unavailable'; reason = 'findall-failed' } }
  if ($null -eq $all) { return @{ outcome = 'unavailable'; reason = 'findall-null' } }

  $best = $null
  $bestArea = [int64]::MaxValue
  $scanned = 0

  for ($i = 0; $i -lt $all.Count; $i++) {
    $el = $all.Item($i)
    if ($null -eq $el) { continue }
    $scanned++

    $r = $null
    try { $r = $el.Current.BoundingRectangle } catch { continue }
    if ($null -eq $r) { continue }
    if ($r.Width -le 0 -or $r.Height -le 0) { continue }
    if ([double]::IsInfinity($r.Width) -or [double]::IsInfinity($r.Height)) { continue }
    if ($sx -lt $r.Left -or $sx -gt $r.Right -or $sy -lt $r.Top -or $sy -gt $r.Bottom) { continue }

    # must advertise Invoke or ExpandCollapse
    $hasInvoke = $false
    $hasExpand = $false
    try { $hasInvoke = $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$null) } catch { }
    if (-not $hasInvoke) {
      try { $hasInvoke = $null -ne $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) } catch { }
    }
    try { $hasExpand = $null -ne $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) } catch { }
    if (-not $hasInvoke -and -not $hasExpand) { continue }

    # coordinate precision guard
    if (-not (Test-CoordIndependentAction $el)) { continue }

    $area = [int64]($r.Width * $r.Height)
    if ($area -lt $bestArea) {
      $bestArea = $area
      $best = $el
      $bestHasExpand = $hasExpand
    }
  }

  if ($null -eq $best) {
    return @{ outcome = 'miss'; scanned = $scanned }
  }

  $name = ''
  $ctype = ''
  try { $name = $best.Current.Name } catch { }
  try { $ctype = $best.Current.ControlType.ProgrammaticName.Replace('ControlType.', '') } catch { }

  $via = ''
  $ok = $false
  Invoke-WithFgShield $hostHwnd {
    if ($bestHasExpand) {
      try {
        $p = $best.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
        $p.Expand(); $script:via = 'UIA.Expand'; $script:ok = $true
      } catch { $script:via = 'UIA.Expand'; $script:ok = $false }
    } else {
      try {
        $p = $best.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke(); $script:via = 'UIA.Invoke'; $script:ok = $true
      } catch { $script:via = 'UIA.Invoke'; $script:ok = $false }
    }
  } | Out-Null

  if ($script:ok) {
    return @{ outcome = 'invoked'; via = $script:via; name = $name; type = $ctype; scanned = $scanned }
  }
  return @{ outcome = 'unavailable'; reason = 'pattern-failed'; name = $name; type = $ctype }
}


function Invoke-Switch {
switch ($Action) {
  'windows' {
    $list = New-Object System.Collections.ArrayList
    $cb = [W+EnumProc]{
      param($h, $p)
      if ([W]::IsWindowVisible($h)) {
        $sb = New-Object System.Text.StringBuilder 512
        [void][W]::GetWindowTextW($h, $sb, 512)
        $title = $sb.ToString()
        if ($title.Trim()) {
          $procId = 0
          [void][W]::GetWindowThreadProcessId($h, [ref]$procId)
          $proc = try { (Get-Process -Id $procId -ErrorAction SilentlyContinue).ProcessName } catch { '' }
          [void]$list.Add(@{ hwnd = [long]$h; title = $title; process = $proc })
        }
      }
      return $true
    }
    [void][W]::EnumWindows($cb, [IntPtr]::Zero)
    Emit @{ ok = $true; windows = @($list) }
    break
  }

  'state' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }

    $sb = New-Object System.Text.StringBuilder 512
    [void][W]::GetWindowTextW($hwnd, $sb, 512)
    $title = $sb.ToString()

    $rect = New-Object W+RECT
    [void][W]::GetWindowRect($hwnd, [ref]$rect)
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top

    $win = Get-AutomationWindow $hwnd
    $nodes = @()
    if ($null -ne $win) { $nodes = Get-Nodes $win ([Math]::Min(400, [Math]::Max(20, $Limit))) }
    $script:UiaCache = @{ hwnd = $hwnd; nodes = $nodes; at = Get-Date }

    $out = @{
      ok = $true
      hwnd = [long]$hwnd
      title = $title
      rect = @{ x = $rect.Left; y = $rect.Top; w = $width; h = $height }
      count = @($nodes).Count
      nodes = @($nodes | ForEach-Object -Begin { $i = 0 } -Process {
        @{ index = $i; type = $_.type; name = $_.name; aid = $_.aid; rect = $_.rect }
        $i++
      })
      # foreground tells the caller whether this window is already in front
      foreground = ([W]::GetForegroundWindow() -eq $hwnd)
    }

    # Window pixels via PrintWindow: does not raise or activate anything.
    if ($WithImage) {
      if ($width -le 0 -or $height -le 0) {
        $out.imageError = 'empty-rect (window minimized?)'
      } else {
        $bmp = New-Object System.Drawing.Bitmap $width, $height
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $hdc = $g.GetHdc()
        $okShot = [W]::PrintWindow($hwnd, $hdc, 2)
        $g.ReleaseHdc($hdc)
        $g.Dispose()

        if ($okShot) {
          $path = if ($ShotPath) { $ShotPath } else {
            [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "vw-win-" + [guid]::NewGuid().ToString("N") + ".png")
          }
          $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
          $out.imagePath = $path
          $out.imageWidth = $width
          $out.imageHeight = $height
        } else {
          $out.imageError = 'PrintWindow failed (DirectComposition window)'
        }
        $bmp.Dispose()
      }
    }

    Emit $out
    break
  }

  'shield_check' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    $cls = Get-WindowClass $hwnd
    $exe = Get-WindowExeName $hwnd
    Emit @{
      ok = $true
      hwnd = [long]$hwnd
      class = $cls
      exe = if ($exe) { $exe.name } else { '' }
      isChromiumTop = [bool]($cls -and ($cls.StartsWith('Chrome_WidgetWin_') -or $cls.StartsWith('CefBrowser')))
      hasChromiumDescendant = (Test-HasChromiumDescendant $hwnd)
      isXamlClass = [bool]($cls -and (Test-XamlHostClass $cls))
      hasXamlDescendant = (Test-HasXamlDescendant $hwnd)
      needsShield = (Test-NeedsFgShield $hwnd)
    }
    break
  }

  'act' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    $win = Get-AutomationWindow $hwnd
    if ($null -eq $win) { Emit @{ ok = $false; error = 'no-automation-element' }; break }

    $nodes = $null
    if ($script:UiaCache.hwnd -eq $hwnd -and
        ((Get-Date) - $script:UiaCache.at).TotalSeconds -lt 30 -and
        $Index -ge 0 -and $Index -lt @($script:UiaCache.nodes).Count) {
      $nodes = $script:UiaCache.nodes
    } else {
      $nodes = Get-Nodes $win ([Math]::Max($Index + 1, 20))
      $script:UiaCache = @{ hwnd = $hwnd; nodes = $nodes; at = Get-Date }
    }
    if ($Index -lt 0 -or $Index -ge @($nodes).Count) {
      Emit @{ ok = $false; error = 'stale_element_token'; message = 'Index out of range; re-read computer_state first.'; count = @($nodes).Count }
      break
    }

    $node = $nodes[$Index]
    $wasForeground = ([W]::GetForegroundWindow() -eq $hwnd)

    # Everything that reaches UIA runs behind the foreground-steal shield:
    # XAML / Chromium hosts call SetForegroundWindow on themselves while
    # handling the pattern, and a disabled top-level can't be raised.
    if ($Foreground) { Force-Foreground $hwnd }

    $script:ok = $false
    $script:via = ''
    $script:err = ''
    try {
      if ($Foreground) {
        try {
          $r = Invoke-NodeAction $node $Kind $Value
          $script:ok = [bool]$r.ok
          $script:via = [string]$r.via
          if ($r.error) { $script:err = [string]$r.error }
        } catch {
          $script:err = $_.Exception.Message
        }
      } else {
        Invoke-WithFgShield $hwnd {
          try {
            $r = Invoke-NodeAction $node $Kind $Value
            $script:ok = [bool]$r.ok
            $script:via = [string]$r.via
            if ($r.error) { $script:err = [string]$r.error }
          } catch {
            $script:err = $_.Exception.Message
          }
        } | Out-Null
      }
    } catch {
      $script:err = $_.Exception.Message
    }

    if ($script:ok) {
      $foregroundChanged = (($wasForeground) -and ([W]::GetForegroundWindow() -ne $hwnd))
      Emit @{
        ok = $true
        via = $script:via
        type = $node.type
        name = $node.name
        foregroundPreserved = -not $foregroundChanged
      }
      break
    }

    # UIA pattern unavailable: fall back to a click at the element center.
    if ($null -ne $node.rect) {
      $cx = [int]($node.rect.x + $node.rect.w / 2)
      $cy = [int]($node.rect.y + $node.rect.h / 2)

      if ($Foreground) {
        Invoke-RealClick $cx $cy 'left'
        Emit @{
          ok = $true
          via = 'SendInput(foreground)'
          type = $node.type
          name = $node.name
          note = 'UIA pattern unavailable; real click at element center'
          foregroundPreserved = $false
        }
        break
      }

      $pt = New-Object W+POINT
      $pt.X = $cx; $pt.Y = $cy
      [void][W]::ScreenToClient($hwnd, [ref]$pt)
      $lp = [IntPtr](($pt.Y -shl 16) -bor ($pt.X -band 0xFFFF))
      [void][W]::PostMessageW($hwnd, [W]::WM_LBUTTONDOWN, [IntPtr]1, $lp)
      [void][W]::PostMessageW($hwnd, [W]::WM_LBUTTONUP, [IntPtr]0, $lp)
      Emit @{
        ok = $true
        via = 'PostMessage'
        type = $node.type
        name = $node.name
        note = 'UIA pattern unavailable; posted click at element center'
        foregroundPreserved = $true
      }
    } else {
      Emit @{ ok = $false; error = 'background_unavailable'; message = $script:err; type = $node.type }
    }
    break
  }

  'click_at' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }

    if ($Foreground) {
      Force-Foreground $hwnd
      Invoke-RealClick $X $Y $Button
      Emit @{ ok = $true; via = 'SendInput(foreground)'; x = $X; y = $Y; button = $Button; foregroundPreserved = $false }
      break
    }

    $wasForeground = ([W]::GetForegroundWindow() -eq $hwnd)

    # CUA's window-scoped hit test: smallest Invoke/ExpandCollapse element
    # containing (X,Y), activated over the accessibility channel with the
    # foreground steal shielded.
    $hit = Invoke-PointInWindow $hwnd $X $Y

    if ($hit.outcome -eq 'invoked') {
      $foregroundChanged = (($wasForeground) -and ([W]::GetForegroundWindow() -ne $hwnd))
      Emit @{
        ok = $true
        via = $hit.via
        name = $hit.name
        type = $hit.type
        x = $X; y = $Y
        foregroundPreserved = -not $foregroundChanged
      }
      break
    }

    # Nothing invokable under the point (canvas / pane / custom surface):
    # post the literal coordinates so the caller's pixel precision survives.
    $cp = New-Object W+POINT
    $cp.X = $X; $cp.Y = $Y
    [void][W]::ScreenToClient($hwnd, [ref]$cp)
    $lp = [IntPtr](($cp.Y -shl 16) -bor ($cp.X -band 0xFFFF))
    [void][W]::PostMessageW($hwnd, [W]::WM_LBUTTONDOWN, [IntPtr]1, $lp)
    [void][W]::PostMessageW($hwnd, [W]::WM_LBUTTONUP, [IntPtr]0, $lp)
    Emit @{
      ok = $true
      via = 'PostMessage'
      x = $X; y = $Y
      hitTest = $hit.outcome
      note = 'no coordinate-independent control under point; posted literal coords'
      foregroundPreserved = $true
    }
    break
  }

  'keys' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    if (-not $Keys) { Emit @{ ok = $false; error = 'keys-required' }; break }

    if ($Delivery -eq 'foreground') {
      Force-Foreground $hwnd
      Start-Sleep -Milliseconds 80
      [System.Windows.Forms.SendKeys]::SendWait($Keys)
      Emit @{ ok = $true; via = 'SendKeys(foreground)'; keys = $Keys }
    } else {
      Emit @{
        ok = $false
        error = 'background_unavailable'
        message = 'Key delivery to a background window is not reliable on Windows. Retry with delivery_mode="foreground" if this window must receive the keys.'
        keys = $Keys
      }
    }
    break
  }

  'type' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }

    if ($Delivery -eq 'foreground') {
      Force-Foreground $hwnd
      Start-Sleep -Milliseconds 80
      $isAscii = $Value -match '^[\x00-\x7F]*$'
      if ($isAscii) {
        [System.Windows.Forms.SendKeys]::SendWait(($Value -replace '([+^%~(){}\[\]])', '{$1}'))
      } else {
        Set-Clipboard -Value $Value
        Start-Sleep -Milliseconds 100
        [System.Windows.Forms.SendKeys]::SendWait('^v')
      }
      Emit @{ ok = $true; via = 'SendKeys(foreground)'; length = $Value.Length }
    } else {
      Emit @{
        ok = $false
        error = 'background_unavailable'
        message = 'Typing without foreground is unreliable on Windows. Prefer computer_act with kind="set_value" on an edit control, or retry with delivery_mode="foreground".'
        length = $Value.Length
      }
    }
    break
  }

  'activate' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    Force-Foreground $hwnd
    Emit @{
      ok = $true
      via = 'SetForegroundWindow'
      foreground = ([W]::GetForegroundWindow() -eq $hwnd)
      hwnd = [long]$hwnd
    }
    break
  }

  'scroll' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    $c = Get-WindowCenter $hwnd
    $cx = if ($X -ge 0) { $X } else { $c.x }
    $cy = if ($Y -ge 0) { $Y } else { $c.y }
    $notches = if ($Delta -eq 0) { 3 } else { [Math]::Abs($Delta) }
    $notches = [Math]::Min(12, $notches)
    $step = if ($Delta -lt 0) { -120 } else { 120 }
    $signed = if ($Delta -lt 0) { -$notches } else { $notches }
    Force-Foreground $hwnd
    Move-Pointer $cx $cy
    for ($i = 0; $i -lt $notches; $i++) {
      [W]::Wheel($step)
      Start-Sleep -Milliseconds 26
    }
    Emit @{ ok = $true; via = 'SendInput(wheel)'; x = $cx; y = $cy; delta = $signed }
    break
  }

  'drag' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    if ($X2 -lt 0 -or $Y2 -lt 0) { Emit @{ ok = $false; error = 'drag-target-required' }; break }
    Force-Foreground $hwnd
    Move-Pointer $X $Y
    [W]::mouse_event([W]::ME_LDOWN, 0, 0, 0, [UIntPtr]::Zero)
    $steps = 16
    for ($i = 1; $i -le $steps; $i++) {
      $t = $i / [double]$steps
      $px = [int]($X + ($X2 - $X) * $t)
      $py = [int]($Y + ($Y2 - $Y) * $t)
      [void][W]::SetCursorPos($px, $py)
      Start-Sleep -Milliseconds 16
    }
    [W]::mouse_event([W]::ME_LUP, 0, 0, 0, [UIntPtr]::Zero)
    Emit @{ ok = $true; via = 'SendInput(foreground)'; fromX = $X; fromY = $Y; toX = $X2; toY = $Y2 }
    break
  }

  'clipboard' {
    if ($Mode -eq 'set') {
      Set-Clipboard -Value $Value
      Emit @{ ok = $true; mode = 'set'; length = $Value.Length }
    } else {
      $text = ''
      try { $text = Get-Clipboard -Raw -ErrorAction Stop } catch { $text = '' }
      Emit @{ ok = $true; mode = 'get'; text = $text }
    }
    break
  }

  'focusrect' {
    if ($hwnd -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'window-not-found' }; break }
    $rect = $null
    $name = ''
    $type = ''
    $win = Get-AutomationWindow $hwnd
    if ($null -ne $win) {
      try {
        $cond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::HasKeyboardFocusProperty, $true)
        $focused = $win.FindFirst([System.Windows.Automation.TreeScope]::Subtree, $cond)
        if ($null -ne $focused) {
          try {
            $b = $focused.Current.BoundingRectangle
            if (-not $b.IsEmpty) {
              $rect = @{ x = [int]$b.X; y = [int]$b.Y; w = [int]$b.Width; h = [int]$b.Height }
            }
          } catch { }
          try { $name = ($focused.Current.Name -replace '\s+', ' ').Trim() } catch { }
          try { $type = $focused.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '' } catch { }
        }
      } catch { }
    }
    if ($null -eq $rect) {
      $c = Get-WindowCenter $hwnd
      $rect = @{ x = $c.x - 10; y = $c.y - 10; w = 20; h = 20 }
    }
    Emit @{ ok = $true; rect = $rect; name = $name; type = $type }
    break
  }

  default {
    Emit @{ ok = $false; error = "unknown action: $Action" }
  }
}
}  # end Invoke-Switch

# ---------------------------------------------------------------------------
# Serve mode: load UIAutomation once, then answer JSON requests over stdin.
# Request:  {"id":1,"action":"state","window":"...","limit":200,...}
# Response: {"id":1,"result":{...}}
# ---------------------------------------------------------------------------
if ($Serve) {
  '{"ready":true}' | Write-Output
  [Console]::Out.Flush()
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $req = $null
    try {
      $req = $line | ConvertFrom-Json
      $script:Action = [string]$req.action
      $script:Window = [string]$req.window
      $script:Index = if ($null -ne $req.index) { [int]$req.index } else { -1 }
      $script:Kind = [string]$req.kind
      $script:Value = [string]$req.value
      $script:Keys = [string]$req.keys
      $script:X = if ($null -ne $req.x) { [int]$req.x } else { -1 }
      $script:Y = if ($null -ne $req.y) { [int]$req.y } else { -1 }
      $script:X2 = if ($null -ne $req.x2) { [int]$req.x2 } else { -1 }
      $script:Y2 = if ($null -ne $req.y2) { [int]$req.y2 } else { -1 }
      $script:Delta = if ($null -ne $req.delta) { [int]$req.delta } else { 0 }
      $script:Mode = if ($req.mode) { [string]$req.mode } else { 'get' }
      $script:Limit = if ($null -ne $req.limit) { [int]$req.limit } else { 200 }
      $script:Delivery = if ($req.delivery) { [string]$req.delivery } else { 'background' }
      $script:Button = if ($req.button) { [string]$req.button } else { 'left' }
      $script:Foreground = [bool]$req.foreground
      $script:WithImage = [bool]$req.withImage
      $script:ShotPath = [string]$req.shotPath
      $script:Result = $null
      $script:hwnd = Find-Window $script:Window
      Invoke-Switch | Out-Null
      @{ id = $req.id; result = $script:Result } | ConvertTo-Json -Depth 8 -Compress
      [Console]::Out.Flush()
    } catch {
      $rid = if ($null -ne $req) { $req.id } else { 0 }
      @{ id = $rid; result = @{ ok = $false; error = $_.Exception.Message } } | ConvertTo-Json -Depth 8 -Compress
      [Console]::Out.Flush()
    }
  }
  exit 0
}

$hwnd = Find-Window $Window
Invoke-Switch