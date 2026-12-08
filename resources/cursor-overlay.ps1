# Cua agent cursor overlay (Windows / PowerShell)
#
# Arrow geometry, glow stack, outline and fill are ported 1:1 from the real
# theme generator in trycua/cua (cursor-overlay/assets/build_default_theme.py):
#   DART_OUTLINE 8 vertices, rotated 20deg upright about hotspot (55,30)
#   glow = 8 stroked copies at widths 44/36/29/23/18/14/10/7
#   body = fill(BLUE) + stroke(WHITE, 5)
#
# Compositing uses UpdateLayeredWindow over a hand-built 32bpp premultiplied
# DIB section -- the same per-pixel alpha Skia gives CUA. Bitmap.GetHbitmap()
# is NOT used: it discards the alpha channel and the window comes out opaque.
#
# WS_EX_NOACTIVATE + ShowWithoutActivation => the overlay never takes focus.
#
# Motion: Dubins arc-straight-arc (resources/dubins.cs), 4s float
# (sway 5 / bob 6 / tilt 2.5deg), click ripple 0.52s + squish 0.12.

param(
  [int]$X = 0,
  [int]$Y = 0,
  [int]$FromX = 0,
  [int]$FromY = 0,
  [switch]$Click,
  [switch]$Static,
  [string]$Session = "default",
  [string]$Dump = "",
  [string]$DumpFrames = "",
  [int]$TargetW = 0,
  [int]$TargetH = 0,
  [int]$TravelMs = 520,
  [int]$HoldMs = 600
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# This machine runs 1920x1080 at 125%, so Windows reports a virtualised
# 1536x864 to a DPI-unaware process and silently rescales every window we
# position. Become DPI-aware before creating any window so coordinates are
# physical pixels and the cursor lands exactly where the driver asked.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiFix {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
"@
try {
  [void][DpiFix]::SetThreadDpiAwarenessContext([IntPtr](-4))  # PER_MONITOR_AWARE_V2
} catch { }
try {
  [void][DpiFix]::SetProcessDPIAware()
} catch { }


$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Add-Type -Path (Join-Path $root "dubins.cs")

# Session colour, straight out of cua's crates/cursor-overlay/src/theme.rs:
#   DEFAULT_CURSOR_FILL = [94,192,232]  ("default" / empty session id)
#   SESSION_CURSOR_FILLS = 9 colours, picked by stable_session_index()
# which reads a trailing -N / _N / .N, then a single trailing letter, then
# falls back to FNV-1a over the whole id.
$DEFAULT_FILL = @(94, 192, 232)
$SESSION_FILLS = @(
  @(178, 132, 255),
  @(247, 132, 170),
  @(96, 218, 174),
  @(244, 178, 66),
  @(76, 204, 224),
  @(221, 113, 236),
  @(232, 82, 98),
  @(184, 220, 54),
  @(80, 126, 236)
)

function Get-SessionFill([string]$id) {
  if ([string]::IsNullOrEmpty($id) -or $id -eq "default") { return $DEFAULT_FILL }
  $count = $SESSION_FILLS.Count

  $idx = $id.LastIndexOfAny([char[]]@('-', '_', '.'))
  $suffix = if ($idx -ge 0) { $id.Substring($idx + 1) } else { $id }

  $num = 0
  if ([int]::TryParse($suffix, [ref]$num) -and $num -gt 0) {
    return $SESSION_FILLS[($num - 1) % $count]
  }

  if ($suffix.Length -eq 1) {
    $ch = $suffix.ToLower()
    if ($ch -match '^[a-z]$') {
      return $SESSION_FILLS[([int][char]$ch - [int][char]'a') % $count]
    }
  }

  # FNV-1a over the id, exact 32-bit wraparound. PowerShell widens the
  # multiply to a signed type, so mask on Int64 and only then narrow.
  [long]$hash = 2166136261
  foreach ($c in $id.ToCharArray()) {
    $hash = $hash -bxor [long][char]$c
    $hash = [long](($hash * 16777619) -band 4294967295L)
  }
  return $SESSION_FILLS[[int]($hash % [long]$count)]
}

$sessionRgb = Get-SessionFill $Session


$cursorSrc = Get-Content (Join-Path $root "cuacursor.cs") -Raw -Encoding UTF8
$cursorSrc = ($cursorSrc -split "`r?`n" | Where-Object { $_ -notmatch '^\s*using\s+[A-Za-z0-9_.]+\s*;\s*$' }) -join "`n"

Add-Type -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

$cursorSrc

public class Win32 {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst,
    ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc,
    int crKey, ref BLENDFUNCTION pblend, int dwFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr h);
  [DllImport("gdi32.dll")]
  public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi,
    uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);

  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  public struct BLENDFUNCTION {
    public byte BlendOp; public byte BlendFlags;
    public byte SourceConstantAlpha; public byte AlphaFormat;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER {
    public int biSize; public int biWidth; public int biHeight;
    public short biPlanes; public short biBitCount; public int biCompression;
    public int biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter;
    public int biClrUsed; public int biClrImportant;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFO {
    public BITMAPINFOHEADER bmiHeader;
    public int bmiColors;
  }

  public const int WS_EX_LAYERED = 0x80000;
  public const int WS_EX_TRANSPARENT = 0x20;
  public const int WS_EX_TOPMOST = 0x8;
  public const int WS_EX_TOOLWINDOW = 0x80;
  public const int WS_EX_NOACTIVATE = 0x8000000;
  public const int ULW_ALPHA = 2;
  public const byte AC_SRC_OVER = 0;
  public const byte AC_SRC_ALPHA = 1;
  public const int BI_RGB = 0;
  public const uint DIB_RGB_COLORS = 0;
}

public class CuaOverlay : Form {
  public PointF Hotspot = new PointF(0, 0);
  public float ArrowScale = 0.55f;
  public double HeadingDeg = 0;
  public double Squish = 0;
  public double RippleK = -1;
  public double MagnetGlow = 0;
  public double SpeedGlow = 0;
  public double GlowAngle = 0;
  public Rectangle Target = Rectangle.Empty;
  public Color Fill = Color.FromArgb(94, 192, 232);

  Bitmap canvas;          // premultiplied ARGB, drawn with GDI+
  public Bitmap Canvas { get { return canvas; } }
  Graphics drawer;
  IntPtr memDc, hDib, oldObj;
  IntPtr bits;
  int w, h;

  public CuaOverlay(int width, int height) {
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    Width = width;
    Height = height;
    w = width;
    h = height;

    canvas = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
    drawer = Graphics.FromImage(canvas);

    IntPtr screenDc = Win32.GetDC(IntPtr.Zero);
    memDc = Win32.CreateCompatibleDC(screenDc);
    Win32.BITMAPINFO bmi = new Win32.BITMAPINFO();
    bmi.bmiHeader.biSize = Marshal.SizeOf(typeof(Win32.BITMAPINFOHEADER));
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;          // top-down
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = Win32.BI_RGB;
    hDib = Win32.CreateDIBSection(screenDc, ref bmi, Win32.DIB_RGB_COLORS,
                                  out bits, IntPtr.Zero, 0);
    oldObj = Win32.SelectObject(memDc, hDib);
    Win32.ReleaseDC(IntPtr.Zero, screenDc);
  }

  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= Win32.WS_EX_NOACTIVATE | Win32.WS_EX_TOOLWINDOW
                  | Win32.WS_EX_LAYERED | Win32.WS_EX_TRANSPARENT
                  | Win32.WS_EX_TOPMOST;
      return cp;
    }
  }

  // The layered DIB is the only surface; the window never paints itself.
  protected override void OnPaintBackground(PaintEventArgs e) { }
  protected override void OnPaint(PaintEventArgs e) { }

  public void Compose(int left, int top) {
    Left = left;
    Top = top;

    Graphics g = drawer;
    g.ResetTransform();
    g.CompositingMode = CompositingMode.SourceCopy;
    g.Clear(Color.Transparent);
    g.CompositingMode = CompositingMode.SourceOver;
    g.SmoothingMode = SmoothingMode.AntiAlias;

    if (MagnetGlow > 0 && !Target.IsEmpty) {
      Rectangle r = Target;
      r.Inflate(6, 6);
      r.Offset(-left, -top);
      int a = (int)(90 * MagnetGlow);
      if (a > 0) {
        using (Pen p = new Pen(Color.FromArgb(a, Fill.R, Fill.G, Fill.B), 2.0f))
          g.DrawRectangle(p, r);
      }
    }

    if (SpeedGlow > 0) {
      int gr = (int)(w * 0.34);
      int gx = (int)Hotspot.X - (int)(Math.Cos(GlowAngle) * 10);
      int gy = (int)Hotspot.Y - (int)(Math.Sin(GlowAngle) * 10);
      for (int rr = gr; rr > 0; rr -= 3) {
        int a = (int)(30 * SpeedGlow * (1 - (double)rr / gr));
        if (a <= 0) continue;
        using (SolidBrush b = new SolidBrush(Color.FromArgb(a, Fill.R, Fill.G, Fill.B)))
          g.FillEllipse(b, gx - rr, gy - rr, rr * 2, rr * 2);
      }
    }

    if (RippleK >= 0 && RippleK < 1) {
      double k = RippleK;
      double easeOut = 1 - Math.Pow(1 - k, 3);
      double rad = 8 + 44 * easeOut;
      float pw = (float)(4.0 * (1 - k) + 1.0);
      int a = (int)(191 * (1 - k));
      if (a > 0) {
        using (Pen p = new Pen(Color.FromArgb(a, Fill.R, Fill.G, Fill.B), pw))
          g.DrawEllipse(p, Hotspot.X - (float)rad, Hotspot.Y - (float)rad,
                        (float)rad * 2, (float)rad * 2);
      }
    }

    Matrix saved = g.Transform;
    g.TranslateTransform(Hotspot.X, Hotspot.Y);
    g.RotateTransform((float)HeadingDeg);
    if (Squish > 0) {
      float s = (float)(1.0 - Squish);
      g.ScaleTransform(s, s);
    }
    g.TranslateTransform(-Hotspot.X, -Hotspot.Y);
    CuaCursor.Paint(g, Hotspot, ArrowScale, Fill);
    g.Transform = saved;

    Push();
  }

  Rectangle lastBounds = Rectangle.Empty;

  void Push() {
    // Copy the premultiplied pixels straight into the DIB section. Going
    // through GetHbitmap() would drop alpha and render an opaque box.
    BitmapData data = canvas.LockBits(new Rectangle(0, 0, w, h),
      ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
    try {
      for (int y = 0; y < h; y++) {
        IntPtr src = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
        IntPtr dst = new IntPtr(bits.ToInt64() + (long)y * w * 4);
        CopyMemory(dst, src, (uint)(w * 4));
      }
    } finally {
      canvas.UnlockBits(data);
    }

    IntPtr screenDc = Win32.GetDC(IntPtr.Zero);
    Win32.SIZE size = new Win32.SIZE();
    size.cx = w; size.cy = h;
    Win32.POINT srcPt = new Win32.POINT();
    srcPt.X = 0; srcPt.Y = 0;
    Win32.POINT dstPt = new Win32.POINT();
    dstPt.X = Left; dstPt.Y = Top;
    Win32.BLENDFUNCTION blend = new Win32.BLENDFUNCTION();
    blend.BlendOp = Win32.AC_SRC_OVER;
    blend.BlendFlags = 0;
    blend.SourceConstantAlpha = 255;
    blend.AlphaFormat = Win32.AC_SRC_ALPHA;

    Win32.UpdateLayeredWindow(Handle, screenDc, ref dstPt, ref size, memDc,
                              ref srcPt, 0, ref blend, Win32.ULW_ALPHA);
    Win32.ReleaseDC(IntPtr.Zero, screenDc);
  }

  [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")]
  static extern void CopyMemory(IntPtr dest, IntPtr src, uint count);
}
"@ -ReferencedAssemblies System.Windows.Forms, System.Drawing

# --- placement --------------------------------------------------------------
# CUA's real spec (crates/cursor-overlay/src/theme.rs):
#   CANVAS_SIZE  = 128 source units
#   DISPLAY_SIZE = 42 points on screen
# so the canvas-to-screen factor is 42/128. Points become physical pixels via
# the live DPI scale, and this process is DPI-aware, so multiply it in.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiScale {
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr d);
  [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr d, int i);
  public static double Get() {
    IntPtr dc = GetDC(IntPtr.Zero);
    int dpi = GetDeviceCaps(dc, 88);   // LOGPIXELSX
    ReleaseDC(IntPtr.Zero, dc);
    return dpi <= 0 ? 1.0 : dpi / 96.0;
  }
}
"@

$CUA_CANVAS = 128.0
$CUA_DISPLAY_PT = 42.0
$dpiScale = [DpiScale]::Get()
$arrowScale = ($CUA_DISPLAY_PT / $CUA_CANVAS) * $dpiScale

# Source-space hotspot is (55,30) on the 128 canvas.
$pad = 40
$hotXPx = 55.0 * $arrowScale
$hotYPx = 30.0 * $arrowScale
$formSize = [int]([Math]::Ceiling(128.0 * $arrowScale + $pad * 2))
$hotspotInForm = New-Object System.Drawing.PointF ([single]($hotXPx + $pad)), ([single]($hotYPx + $pad))

Write-Output ("[cursor] dpiScale=" + [Math]::Round($dpiScale, 3) + " arrowScale=" + [Math]::Round($arrowScale, 4) + " form=" + $formSize + " hotspot=" + $hotspotInForm.X + "," + $hotspotInForm.Y) | Out-Null


$start = New-Object Win32+POINT
[void][Win32]::GetCursorPos([ref]$start)
if ($FromX -ne 0 -or $FromY -ne 0) {
  $start.X = $FromX
  $start.Y = $FromY
}

$form = New-Object CuaOverlay $formSize, $formSize
$form.Hotspot = $hotspotInForm
$form.ArrowScale = $arrowScale
$form.Fill = [System.Drawing.Color]::FromArgb($sessionRgb[0], $sessionRgb[1], $sessionRgb[2])

$sway = 5.0
$bob = 6.0
$lift = 5.0
$tiltRad = 2.5 * [Math]::PI / 180

if ($DumpFrames) {
  # Offscreen contact sheet: walk the Dubins path and paint the real cursor at
  # each sample. No window, no screen capture, so it works while locked.
  New-Item -ItemType Directory -Force -Path $DumpFrames | Out-Null

  $path = [Dubins]::Plan(
    [double]$FromX, [double]$FromY, 0.0,
    [double]$X, [double]$Y, 0.0,
    0.0, 80.0
  )

  $cols = 6
  $rows = 4
  $cell = 150
  $sheet = New-Object System.Drawing.Bitmap ($cell * $cols), ($cell * $rows)
  $sg = [System.Drawing.Graphics]::FromImage($sheet)
  $sg.Clear([System.Drawing.Color]::FromArgb(255, 26, 28, 32))
  $sg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  $fill = [System.Drawing.Color]::FromArgb($sessionRgb[0], $sessionRgb[1], $sessionRgb[2])
  $total = $cols * $rows
  $samples = @()
  for ($i = 0; $i -lt $total; $i++) {
    $t = $i / ($total - 1.0)
    $e = 1 - [Math]::Pow(1 - $t, 3)
    $st = $path.Sample($path.Length * $e)

    $cx = ($i % $cols) * $cell + $cell / 2
    $cy = [int][Math]::Floor($i / $cols) * $cell + $cell / 2

    $saved = $sg.Transform
    $sg.TranslateTransform($cx, $cy)
    $hdg = $st.Heading * 180 / [Math]::PI
    $upright = [Math]::Min(1, (1 - $t) * 2.5)
    $sg.RotateTransform([single]($hdg * $upright))
    $sg.TranslateTransform(-$cx, -$cy)
    [CuaCursor]::Paint($sg, (New-Object System.Drawing.PointF $cx, $cy), $arrowScale, $fill)
    $sg.Transform = $saved

    $samples += ("t={0:F2} head={1:F1}" -f $t, ($hdg * $upright))
  }

  $sg.Dispose()
  $sheet.Save((Join-Path $DumpFrames "contact-sheet.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $sheet.Dispose()

  Write-Output ("pathLength=" + [Math]::Round($path.Length, 1))
  Write-Output ($samples -join "`n")
  exit 0
}

if ($Static) {
  $form.Show()
  $form.HeadingDeg = 0
  $form.Compose([int]($X - $hotspotInForm.X), [int]($Y - $hotspotInForm.Y))
  if ($Dump) {
    $form.Canvas.Save($Dump, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  if ($env:CUA_READY_FILE) {
    $r = "{""left"":" + $form.Left + ",""top"":" + $form.Top + ",""w"":" + $form.Width + ",""h"":" + $form.Height + "}"
    Set-Content -Path $env:CUA_READY_FILE -Value $r -Encoding UTF8
  }
  Start-Sleep -Milliseconds $HoldMs
  $form.Close()
  $form.Dispose()
  "{""ok"":true,""static"":true,""x"":$X,""y"":$Y}"
  exit 0
}

$path = [Dubins]::Plan(
  [double]$start.X, [double]$start.Y, 0.0,
  [double]$X, [double]$Y, 0.0,
  0.0, 80.0
)

$form.Compose([int]($start.X - $hotspotInForm.X), [int]($start.Y - $hotspotInForm.Y))

if ($TargetW -gt 0 -and $TargetH -gt 0) {
  $form.Target = New-Object System.Drawing.Rectangle ($X - [int]($TargetW / 2)), ($Y - [int]($TargetH / 2)), $TargetW, $TargetH
}

if ($env:CUA_READY_FILE) {
  $r = "{""left"":" + $form.Left + ",""top"":" + $form.Top + ",""w"":" + $form.Width + ",""h"":" + $form.Height + "}"
  Set-Content -Path $env:CUA_READY_FILE -Value $r -Encoding UTF8
}

$frames = [Math]::Max(24, [int]($TravelMs / 16))
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$prevX = $start.X
$prevY = $start.Y

for ($i = 1; $i -le $frames; $i++) {
  $t = $i / $frames
  $e = 1 - [Math]::Pow(1 - $t, 3)
  $st = $path.Sample($path.Length * $e)

  if ($Click) { $settle = [Math]::Min(1, (1 - $t) * 2.2) }
  else { $settle = [Math]::Min(1, $t * 1.6) }

  $secs = $sw.Elapsed.TotalSeconds
  $angle = (($secs % 4.0) / 4.0) * 2 * [Math]::PI
  $fx = $sway * [Math]::Sin($angle) * $settle
  $fy = ($bob * [Math]::Cos($angle) - $lift) * $settle

  # tip tracks the path heading while travelling, upright again before arrival
  $hdg = $st.Heading * 180 / [Math]::PI
  $upright = [Math]::Min(1, (1 - $t) * 2.5)
  $tilt = ($tiltRad * [Math]::Cos($angle)) * $settle * 180 / [Math]::PI
  $form.HeadingDeg = $hdg * $upright + $tilt

  $px = [int]($st.X + $fx)
  $py = [int]($st.Y + $fy)

  $dx = $px - $prevX
  $dy = $py - $prevY
  $speed = [Math]::Sqrt($dx * $dx + $dy * $dy)
  $form.SpeedGlow = [Math]::Min(1, $speed / 12.0) * [Math]::Sin($t * [Math]::PI)
  if ($speed -gt 0.5) { $form.GlowAngle = [Math]::Atan2($dy, $dx) }
  $prevX = $px
  $prevY = $py

  $form.Compose($px - [int]$hotspotInForm.X, $py - [int]$hotspotInForm.Y)
  Start-Sleep -Milliseconds 16
}

$form.HeadingDeg = 0
$form.SpeedGlow = 0

if ($TargetW -gt 0) {
  $msw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($msw.Elapsed.TotalSeconds -lt 0.7) {
    $form.MagnetGlow = 1 - ($msw.Elapsed.TotalSeconds / 0.7)
    $form.Compose([int]($X - $hotspotInForm.X), [int]($Y - $hotspotInForm.Y))
    Start-Sleep -Milliseconds 24
  }
  $form.MagnetGlow = 0
}

if ($Click) {
  $csw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    $age = $csw.Elapsed.TotalSeconds
    if ($age -gt 0.6) { break }
    if ($age -lt 0.09) {
      $form.Squish = 0.12 * [Math]::Min($age / 0.05, 1.0)
    } else {
      $after = $age - 0.09
      $form.Squish = 0.12 * [Math]::Max([Math]::Cos([Math]::Min($after / 0.22, 1.0) * [Math]::PI * 1.5), 0) * [Math]::Max(1 - $after / 0.22, 0)
    }
    if ($age -lt 0.52) { $form.RippleK = $age / 0.52 } else { $form.RippleK = -1 }
    $form.Compose([int]($X - $hotspotInForm.X), [int]($Y - $hotspotInForm.Y))
    Start-Sleep -Milliseconds 16
  }
  $form.Squish = 0
  $form.RippleK = -1
}

$sw2 = [System.Diagnostics.Stopwatch]::StartNew()
while ($sw2.Elapsed.TotalMilliseconds -lt $HoldMs) {
  $secs = $sw2.Elapsed.TotalSeconds
  $angle = (($secs % 4.0) / 4.0) * 2 * [Math]::PI
  $form.HeadingDeg = ($tiltRad * [Math]::Cos($angle)) * 180 / [Math]::PI
  $fx = [int]($sway * [Math]::Sin($angle))
  $fy = [int]($bob * [Math]::Cos($angle) - $lift)
  $form.Compose(($X + $fx) - [int]$hotspotInForm.X, ($Y + $fy) - [int]$hotspotInForm.Y)
  Start-Sleep -Milliseconds 33
}

$form.Close()
$form.Dispose()

"{""ok"":true,""x"":$X,""y"":$Y,""pathLength"":" + [Math]::Round($path.Length, 1) + "}"