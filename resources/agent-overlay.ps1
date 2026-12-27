# VeyraWorker agent takeover overlay (Windows / PowerShell)
#
# 控制期间的常驻视觉层：
#   - 屏幕四周蓝色呼吸泛光
#   - 使用 resources/cursor-dark.png / cursor-light.png 作为 Agent 光标
#   - 顶部浮窗：VeyraWorker 正在控制你的电脑 / 按 ESC 退出
#   - ESC 全局热键：写 abort 标记、收起接管层，让 agent 立刻停手
#
# 由 computer-control 插件常驻拉起一次，通过命令文件通信：
#   {"seq":1,"cmd":"show"}
#   {"seq":2,"cmd":"move","x":100,"y":200,"click":true,"tw":40,"th":20,"ms":380}
#   {"seq":3,"cmd":"hide"}
#   {"seq":4,"cmd":"quit"}

param(
  [string]$Session = "default",
  [string]$CmdFile = "",
  [string]$AbortFile = "",
  # 命名管道（去掉 \\.\pipe\ 前缀）：插件是服务端，overlay 连上去后双向实时通信。
  # 管道断了就退回 CmdFile 轮询，行为与旧版一致。
  [string]$PipeName = "",
  # ESC 中止的约定退出码：插件看到 42 就认定为用户中止
  [int]$AbortExitCode = 42,
  [int]$IdleMs = 15000,
  [int]$ParentPid = 0,
  [string]$Sprite = "",
  [int]$DisplaySize = 42,
  [string]$DumpPath = "",
  [string]$LogFile = "",
  [switch]$NoHideCursor
)

function Log([string]$m) {
  if (-not $LogFile) { return }
  try {
    Add-Content -LiteralPath $LogFile -Value ("[{0}] {1}" -f (Get-Date).ToString("HH:mm:ss.fff"), $m)
  } catch { }
}

$ErrorActionPreference = "Stop"

# ---- 单实例锁 -----------------------------------------------------------------
# 同一个父进程（插件宿主）只允许一个 overlay：历史进程没退干净时，新实例直接退出，
# 避免两个泛光层 / 两个 ESC 钩子 / 两个光标隐藏者互相打架。
$overlayMutex = $null
if ($ParentPid -gt 0) {
  try {
    $mutexName = "Local\VeyraOverlay-" + $ParentPid
    $overlayMutex = New-Object System.Threading.Mutex($false, $mutexName)
    $owned = $false
    try {
      $owned = $overlayMutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
      # 上一个持有者被强杀：所有权已经转过来，继续用
      $owned = $true
    }
    if (-not $owned) {
      Log "another overlay already running for parent $ParentPid; exit"
      Write-Output '{"ok":false,"error":"already-running"}'
      exit 0
    }
  } catch {
    $overlayMutex = $null
  }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# DPI：本机 1920x1080 @125%，不做感知的话坐标系会被系统虚拟化。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class DpiFix {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
'@
try { [void][DpiFix]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch { }
try { [void][DpiFix]::SetProcessDPIAware() } catch { }

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Add-Type -Path (Join-Path $root "dubins.cs")

# ---- 配色 -------------------------------------------------------------------
$ACCENT = @(86, 196, 255)
$ACCENT2 = @(140, 214, 255)

$DEFAULT_FILL = @(94, 192, 232)
$SESSION_FILLS = @(
  @(178, 132, 255), @(247, 132, 170), @(96, 218, 174), @(244, 178, 66),
  @(76, 204, 224), @(221, 113, 236), @(232, 82, 98), @(184, 220, 54), @(80, 126, 236)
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
  [long]$hash = 2166136261
  foreach ($c in $id.ToCharArray()) {
    $hash = $hash -bxor [long][char]$c
    $hash = [long](($hash * 16777619) -band 4294967295L)
  }
  return $SESSION_FILLS[[int]($hash % [long]$count)]
}

$sessionRgb = Get-SessionFill $Session
$fill = [System.Drawing.Color]::FromArgb($sessionRgb[0], $sessionRgb[1], $sessionRgb[2])

# ---- 选择光标贴图 -----------------------------------------------------------
# 按系统主题：深色模式用浅色光标，浅色模式用深色光标。
$sysLight = $true
try {
  $v = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name AppsUseLightTheme -ErrorAction Stop).AppsUseLightTheme
  $sysLight = ($v -ne 0)
} catch { }

if (-not $Sprite) {
  $useDarkCursor = $sysLight
  $Sprite = if ($useDarkCursor) { Join-Path $root "cursor-dark.png" } else { Join-Path $root "cursor-light.png" }
  Log ("systemLight=" + $sysLight + " darkCursor=" + $useDarkCursor)
}
$hotX = 0.157
$hotY = 0.120
if ((Split-Path -Leaf $Sprite) -match 'light') { $hotX = 0.159; $hotY = 0.113 }
Log ("sprite=" + $Sprite)

# ---- C#：分层窗口 / 泛光 / 贴图光标 / 浮窗 / ESC 钩子 ------------------------
$cs = @'
using System;
using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

public class OW {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst,
    ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc,
    int crKey, ref BLENDFUNCTION pblend, int dwFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi,
    uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int ShowCursor(bool show);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr CreateCursor(IntPtr hInst, int xHot, int yHot, int w, int h, byte[] andPlane, byte[] xorPlane);
  [DllImport("user32.dll")] public static extern bool SetSystemCursor(IntPtr hcur, uint id);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, IntPtr pv, uint winIni);

  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx, cy; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  public struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount;
    public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public int bmiColors; }

  public const int WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOPMOST = 0x8;
  public const int WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x8000000;
  public const int ULW_ALPHA = 2, BI_RGB = 0;
  public const uint SWP_NOSIZE = 1, SWP_NOMOVE = 2, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
}

public class OverlayLayer : Form {
  protected Bitmap canvas;
  protected Graphics drawer;
  IntPtr memDc, hDib, oldObj, bits;
  protected int ow, oh;

  public Bitmap Canvas { get { return canvas; } }

  public OverlayLayer(int width, int height, int left, int top) {
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    Width = width; Height = height; Left = left; Top = top;
    ow = width; oh = height;
    canvas = new Bitmap(ow, oh, PixelFormat.Format32bppPArgb);
    drawer = Graphics.FromImage(canvas);

    IntPtr sdc = OW.GetDC(IntPtr.Zero);
    memDc = OW.CreateCompatibleDC(sdc);
    OW.BITMAPINFO bmi = new OW.BITMAPINFO();
    bmi.bmiHeader.biSize = Marshal.SizeOf(typeof(OW.BITMAPINFOHEADER));
    bmi.bmiHeader.biWidth = ow; bmi.bmiHeader.biHeight = -oh;
    bmi.bmiHeader.biPlanes = 1; bmi.bmiHeader.biBitCount = 32; bmi.bmiHeader.biCompression = OW.BI_RGB;
    hDib = OW.CreateDIBSection(sdc, ref bmi, 0, out bits, IntPtr.Zero, 0);
    oldObj = OW.SelectObject(memDc, hDib);
    OW.ReleaseDC(IntPtr.Zero, sdc);
  }

  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= OW.WS_EX_NOACTIVATE | OW.WS_EX_TOOLWINDOW | OW.WS_EX_LAYERED
                  | OW.WS_EX_TRANSPARENT | OW.WS_EX_TOPMOST;
      return cp;
    }
  }
  protected override void OnPaintBackground(PaintEventArgs e) { }
  protected override void OnPaint(PaintEventArgs e) { }

  public void Raise() {
    OW.SetWindowPos(Handle, OW.HWND_TOPMOST, 0, 0, 0, 0,
      OW.SWP_NOMOVE | OW.SWP_NOSIZE | OW.SWP_NOACTIVATE | OW.SWP_SHOWWINDOW);
  }

  protected void CopyToDib() {
    BitmapData data = canvas.LockBits(new Rectangle(0, 0, ow, oh), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
    try {
      for (int y = 0; y < oh; y++) {
        IntPtr src = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
        IntPtr dst = new IntPtr(bits.ToInt64() + (long)y * ow * 4);
        CopyMemory(dst, src, (uint)(ow * 4));
      }
    } finally { canvas.UnlockBits(data); }
  }

  public void Push(byte alpha) { CopyToDib(); PushAlpha(alpha); }

  public void PushAlpha(byte alpha) {
    IntPtr sdc = OW.GetDC(IntPtr.Zero);
    OW.SIZE size = new OW.SIZE(); size.cx = ow; size.cy = oh;
    OW.POINT sp = new OW.POINT();
    OW.POINT dp = new OW.POINT(); dp.X = Left; dp.Y = Top;
    OW.BLENDFUNCTION b = new OW.BLENDFUNCTION();
    b.BlendOp = 0; b.SourceConstantAlpha = alpha; b.AlphaFormat = 1;
    OW.UpdateLayeredWindow(Handle, sdc, ref dp, ref size, memDc, ref sp, 0, ref b, OW.ULW_ALPHA);
    OW.ReleaseDC(IntPtr.Zero, sdc);
  }

  [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")]
  static extern void CopyMemory(IntPtr dest, IntPtr src, uint count);
}

public class BorderLayer : OverlayLayer {
  public BorderLayer(int w, int h, int l, int t) : base(w, h, l, t) { }

  static GraphicsPath Rounded(RectangleF r, float rad) {
    GraphicsPath p = new GraphicsPath();
    float d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90);
    p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }

  public void Draw(Color fill) {
    Graphics g = drawer;
    g.ResetTransform();
    g.CompositingMode = CompositingMode.SourceCopy;
    g.Clear(Color.Transparent);
    g.CompositingMode = CompositingMode.SourceOver;
    g.SmoothingMode = SmoothingMode.AntiAlias;

    float inset = 10f;
    RectangleF r = new RectangleF(inset, inset, ow - inset * 2, oh - inset * 2);
    Color second = Color.FromArgb(140, 214, 255);

    using (GraphicsPath path = Rounded(r, 20f)) {
      int[] widths = new int[] { 70, 56, 44, 34, 26, 20, 15, 11, 8, 5, 3 };
      int[] alphas = new int[] { 5, 7, 10, 14, 19, 26, 35, 47, 64, 88, 118 };
      for (int i = 0; i < widths.Length; i++) {
        using (Pen p = new Pen(Color.FromArgb(alphas[i], fill), widths[i]))
          g.DrawPath(p, path);
      }
      using (LinearGradientBrush lb = new LinearGradientBrush(
               new PointF(r.Left, r.Top), new PointF(r.Right, r.Bottom), fill, second)) {
        using (Pen p = new Pen(lb, 2.2f)) g.DrawPath(p, path);
      }
      using (Pen p = new Pen(Color.FromArgb(70, Color.White), 1f))
        g.DrawPath(p, path);
    }
    Push(255);
  }
}

public class Sfx {
  // Real separable box blur, two passes -> smooth Gaussian-ish edge.
  // Source is premultiplied ARGB, so blurring B/G/R/A independently is safe.
  public static Image Blur(Image src, int radius) {
    int w = src.Width, h = src.Height;
    Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
    using (Graphics g = Graphics.FromImage(bmp)) {
      g.CompositingMode = CompositingMode.SourceCopy;
      g.DrawImage(src, 0, 0, w, h);
    }

    BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadWrite, PixelFormat.Format32bppPArgb);
    int stride = data.Stride;
    byte[] buf = new byte[stride * h];
    Marshal.Copy(data.Scan0, buf, 0, buf.Length);

    for (int pass = 0; pass < 2; pass++) {
      BoxBlurH(buf, w, h, stride, radius);
      BoxBlurV(buf, w, h, stride, radius);
    }

    Marshal.Copy(buf, 0, data.Scan0, buf.Length);
    bmp.UnlockBits(data);
    return bmp;
  }

  static void BoxBlurH(byte[] buf, int w, int h, int stride, int r) {
    byte[] outRow = new byte[w * 4];
    for (int y = 0; y < h; y++) {
      int row = y * stride;
      int[] sum = new int[4];
      for (int k = -r; k <= r; k++) {
        int x = Math.Min(w - 1, Math.Max(0, k));
        int p = row + x * 4;
        sum[0] += buf[p]; sum[1] += buf[p + 1]; sum[2] += buf[p + 2]; sum[3] += buf[p + 3];
      }
      int div = r * 2 + 1;
      for (int x = 0; x < w; x++) {
        outRow[x * 4] = (byte)(sum[0] / div);
        outRow[x * 4 + 1] = (byte)(sum[1] / div);
        outRow[x * 4 + 2] = (byte)(sum[2] / div);
        outRow[x * 4 + 3] = (byte)(sum[3] / div);
        int addX = Math.Min(w - 1, x + r + 1);
        int subX = Math.Max(0, x - r);
        int ap = row + addX * 4, sp = row + subX * 4;
        sum[0] += buf[ap] - buf[sp];
        sum[1] += buf[ap + 1] - buf[sp + 1];
        sum[2] += buf[ap + 2] - buf[sp + 2];
        sum[3] += buf[ap + 3] - buf[sp + 3];
      }
      Array.Copy(outRow, 0, buf, row, w * 4);
    }
  }

  static void BoxBlurV(byte[] buf, int w, int h, int stride, int r) {
    byte[] outCol = new byte[h * 4];
    for (int x = 0; x < w; x++) {
      int col = x * 4;
      int[] sum = new int[4];
      for (int k = -r; k <= r; k++) {
        int y = Math.Min(h - 1, Math.Max(0, k));
        int p = y * stride + col;
        sum[0] += buf[p]; sum[1] += buf[p + 1]; sum[2] += buf[p + 2]; sum[3] += buf[p + 3];
      }
      int div = r * 2 + 1;
      for (int y = 0; y < h; y++) {
        outCol[y * 4] = (byte)(sum[0] / div);
        outCol[y * 4 + 1] = (byte)(sum[1] / div);
        outCol[y * 4 + 2] = (byte)(sum[2] / div);
        outCol[y * 4 + 3] = (byte)(sum[3] / div);
        int addY = Math.Min(h - 1, y + r + 1);
        int subY = Math.Max(0, y - r);
        int ap = addY * stride + col, sp = subY * stride + col;
        sum[0] += buf[ap] - buf[sp];
        sum[1] += buf[ap + 1] - buf[sp + 1];
        sum[2] += buf[ap + 2] - buf[sp + 2];
        sum[3] += buf[ap + 3] - buf[sp + 3];
      }
      for (int y = 0; y < h; y++) {
        int p = y * stride + col;
        buf[p] = outCol[y * 4]; buf[p + 1] = outCol[y * 4 + 1];
        buf[p + 2] = outCol[y * 4 + 2]; buf[p + 3] = outCol[y * 4 + 3];
      }
    }
  }

  public static void DrawImageAlpha(Graphics g, Image img, RectangleF dest, float alpha) {
    ColorMatrix cm = new ColorMatrix();
    cm.Matrix33 = alpha;
    ImageAttributes ia = new ImageAttributes();
    ia.SetColorMatrix(cm);
    Rectangle dr = new Rectangle((int)dest.X, (int)dest.Y, (int)dest.Width, (int)dest.Height);
    g.DrawImage(img, dr, 0, 0, img.Width, img.Height, GraphicsUnit.Pixel, ia);
    ia.Dispose();
  }
}

public class SpriteCursorLayer : OverlayLayer {
  public Image Sprite;
  public Image BlurSprite;
  public double AuraAlpha = 0.55;
  public float HotXRatio = 0.157f, HotYRatio = 0.120f;
  public int DisplaySize = 76;
  public PointF Hotspot = new PointF(0, 0);
  public double HeadingDeg = 0, Squish = 0, MagnetGlow = 0, SpeedGlow = 0, GlowAngle = 0;
  public Rectangle Target = Rectangle.Empty;
  public Color Fill = Color.FromArgb(94, 192, 232);

  public SpriteCursorLayer(int w, int h, int l, int t) : base(w, h, l, t) { }

  public void Render() {
    Graphics g = drawer;
    g.ResetTransform();
    g.CompositingMode = CompositingMode.SourceCopy;
    g.Clear(Color.Transparent);
    g.CompositingMode = CompositingMode.SourceOver;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.InterpolationMode = InterpolationMode.HighQualityBicubic;

    // Edge-only blur: a same-size, heavily blurred copy sits UNDER the crisp
    // sprite, so only the soft rim spills out. The body is never blurred and
    // no second "mini cursor" can show through.
    float size0 = DisplaySize;
    float ddx = Hotspot.X - HotXRatio * size0;
    float ddy = Hotspot.Y - HotYRatio * size0;

    float ar = DisplaySize * 1.2f;
    using (GraphicsPath gp = new GraphicsPath()) {
      gp.AddEllipse(Hotspot.X - ar, Hotspot.Y - ar, ar * 2, ar * 2);
      using (PathGradientBrush pg = new PathGradientBrush(gp)) {
        pg.CenterColor = Color.FromArgb((int)(40 * AuraAlpha), Fill);
        pg.SurroundColors = new Color[] { Color.FromArgb(0, Fill) };
        g.FillPath(pg, gp);
      }
    }
    if (BlurSprite != null) {
      Sfx.DrawImageAlpha(g, BlurSprite, new RectangleF(ddx, ddy, size0, size0),
        (float)Math.Max(0, Math.Min(1, AuraAlpha)));
    }

    if (MagnetGlow > 0 && !Target.IsEmpty) {
      Rectangle r = Target;
      r.Inflate(7, 7);
      r.Offset(-Left, -Top);
      int a = (int)(110 * MagnetGlow);
      if (a > 0) {
        using (Pen p = new Pen(Color.FromArgb(a, Fill.R, Fill.G, Fill.B), 2.2f))
          g.DrawRectangle(p, r);
      }
    }

    if (SpeedGlow > 0) {
      int gr = (int)(ow * 0.34);
      int gx = (int)Hotspot.X - (int)(Math.Cos(GlowAngle) * 10);
      int gy = (int)Hotspot.Y - (int)(Math.Sin(GlowAngle) * 10);
      for (int rr = gr; rr > 0; rr -= 3) {
        int a = (int)(34 * SpeedGlow * (1 - (double)rr / gr));
        if (a <= 0) continue;
        using (SolidBrush b = new SolidBrush(Color.FromArgb(a, Fill.R, Fill.G, Fill.B)))
          g.FillEllipse(b, gx - rr, gy - rr, rr * 2, rr * 2);
      }
    }

    // 点击反馈只保留轻微 squish，不再画空心涟漪圆

    float size = DisplaySize;
    float dx = Hotspot.X - HotXRatio * size;
    float dy = Hotspot.Y - HotYRatio * size;

    Matrix saved = g.Transform;
    g.TranslateTransform(Hotspot.X, Hotspot.Y);
    g.RotateTransform((float)HeadingDeg);
    if (Squish > 0) {
      float s = (float)(1.0 - Squish);
      g.ScaleTransform(s, s);
    }
    g.TranslateTransform(-Hotspot.X, -Hotspot.Y);
    if (Sprite != null) g.DrawImage(Sprite, dx, dy, size, size);
    g.Transform = saved;

    Push(255);
  }
}

public class HudLayer : OverlayLayer {
  public Color Accent = Color.FromArgb(86, 196, 255);
  public int DotAlpha = 255;
  public string Line1 = "VeyraWorker 正在控制你的电脑";
  public string Line2 = "退出";
  public Bitmap Backdrop;
  Font f1, f2, f3;
  Color tint, borderCol, textCol, subtleCol, keyFill, keyBorder, keyText;

  public HudLayer(int w, int h, int l, int t) : base(w, h, l, t) {
    f1 = MakeFont(12.5f, FontStyle.Bold);
    f2 = MakeFont(9.5f, FontStyle.Regular);
    f3 = MakeFont(8.5f, FontStyle.Bold);
    SetTheme(false);
  }

  // 跟随主程序主题：浅色用 --bg-elevated #fff / 深色用 #15202e
  public void SetTheme(bool light) {
    if (light) {
      tint = Color.FromArgb(209, 255, 255, 255);
      borderCol = Color.FromArgb(28, 20, 45, 85);
      textCol = Color.FromArgb(13, 21, 36);
      subtleCol = Color.FromArgb(91, 107, 127);
      keyFill = Color.FromArgb(16, 0, 0, 0);
      keyBorder = Color.FromArgb(32, 20, 45, 85);
      keyText = Color.FromArgb(60, 72, 90);
    } else {
      tint = Color.FromArgb(209, 21, 32, 46);
      borderCol = Color.FromArgb(28, 190, 215, 255);
      textCol = Color.FromArgb(238, 244, 253);
      subtleCol = Color.FromArgb(159, 176, 199);
      keyFill = Color.FromArgb(18, 255, 255, 255);
      keyBorder = Color.FromArgb(34, 190, 215, 255);
      keyText = Color.FromArgb(200, 210, 226);
    }
  }

  // 用主程序内嵌的 MiSans VF，标题取 Semibold、正文取 Regular
  public void SetFamilies(FontFamily title, FontFamily body) {
    FontFamily bt = body != null ? body : FontFamily.GenericSansSerif;
    FontFamily ht = title != null ? title : bt;
    f1.Dispose(); f2.Dispose(); f3.Dispose();
    f1 = new Font(ht, 12.5f, FontStyle.Regular);
    f2 = new Font(bt, 9.5f, FontStyle.Regular);
    f3 = new Font(ht, 8.5f, FontStyle.Regular);
  }

  // 亚克力：抓浮窗背后的桌面像素，模糊后再叠加主程序的 82% tint
  public void CaptureBackdrop(int sx, int sy) {
    if (Backdrop != null) Backdrop.Dispose();
    Bitmap src = new Bitmap(ow, oh, PixelFormat.Format32bppPArgb);
    using (Graphics g = Graphics.FromImage(src)) {
      g.CopyFromScreen(sx, sy, 0, 0, new Size(ow, oh));
    }
    Backdrop = (Bitmap)Sfx.Blur(src, 18);
    src.Dispose();
  }

  static Font MakeFont(float size, FontStyle style) {
    string[] names = new string[] { "Smiley Sans", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI" };
    foreach (string n in names) {
      try {
        Font f = new Font(n, size, style);
        if (f.Name.Length > 0) return f;
      } catch { }
    }
    return new Font(FontFamily.GenericSansSerif, size, style);
  }

  static GraphicsPath Rounded(RectangleF r, float rad) {
    GraphicsPath p = new GraphicsPath();
    float d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90);
    p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }

  public void Draw() {
    Graphics g = drawer;
    g.ResetTransform();
    g.CompositingMode = CompositingMode.SourceCopy;
    g.Clear(Color.Transparent);
    g.CompositingMode = CompositingMode.SourceOver;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    // 透明画布上必须用灰度抗锯齿；ClearType 会产生严重彩边
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
    g.PixelOffsetMode = PixelOffsetMode.HighQuality;

    float w = ow, h = oh;
    // 主程序 --radius-md: 16px
    float radius = 16f;
    RectangleF body = new RectangleF(1.5f, 1.5f, w - 3, h - 3);

    // 主程序是 shadow-lg，不是发光；这里只用一层很淡的投影
    for (int i = 3; i >= 1; i--) {
      using (GraphicsPath sp = Rounded(new RectangleF(2 - i, 3 + i, w - 4 + i * 2, h - 4 + i), radius + i))
      using (SolidBrush sb = new SolidBrush(Color.FromArgb(16, 0, 0, 0)))
        g.FillPath(sb, sp);
    }

    using (GraphicsPath path = Rounded(body, radius)) {
      if (Backdrop != null) {
        Region old = g.Clip;
        g.SetClip(path, CombineMode.Replace);
        g.DrawImage(Backdrop, 0, 0, ow, oh);
        g.Clip = old;
        // color-mix(--bg-elevated 82%) 的 tint
        using (SolidBrush tb = new SolidBrush(tint))
          g.FillPath(tb, path);
      } else {
        using (SolidBrush b = new SolidBrush(Color.FromArgb(238, tint)))
          g.FillPath(b, path);
      }
      // 主程序 --border: #bed7ff1c / 浅色 #142d551f
      using (Pen p = new Pen(borderCol, 1f)) g.DrawPath(p, path);
      using (Pen p = new Pen(Color.FromArgb(16, 255, 255, 255), 1f)) g.DrawPath(p, path);
    }

    using (StringFormat sf = new StringFormat()) {
      sf.LineAlignment = StringAlignment.Center;
      sf.Alignment = StringAlignment.Near;
      using (SolidBrush b = new SolidBrush(textCol))  // --fg
        g.DrawString(Line1, f1, b, new RectangleF(20, 0, w - 20 - 98, h), sf);
    }

    // divider
    using (Pen p = new Pen(Color.FromArgb(26, borderCol), 1f))
      g.DrawLine(p, w - 92, 12, w - 92, h - 12);

    // ESC keycap
    RectangleF key = new RectangleF(w - 82, h / 2 - 9, 30, 18);
    using (GraphicsPath kp = Rounded(key, 6f)) {
      using (SolidBrush b = new SolidBrush(keyFill)) g.FillPath(b, kp);
      using (Pen p = new Pen(keyBorder, 1f)) g.DrawPath(p, kp);
    }
    using (StringFormat sf = new StringFormat()) {
      sf.Alignment = StringAlignment.Center; sf.LineAlignment = StringAlignment.Center;
      using (SolidBrush b = new SolidBrush(keyText))
        g.DrawString("ESC", f3, b, key, sf);
    }

    using (StringFormat sf = new StringFormat()) {
      sf.Alignment = StringAlignment.Near; sf.LineAlignment = StringAlignment.Center;
      using (SolidBrush b = new SolidBrush(subtleCol))  // --fg-subtle
        g.DrawString(Line2, f2, b, new RectangleF(w - 45, 0, 40, h), sf);
    }

    Push(255);
  }
}

public class EscHook {
  public static volatile bool Pressed = false;
  delegate IntPtr Proc(int nCode, IntPtr wParam, IntPtr lParam);
  static Proc _proc;
  static IntPtr _hook = IntPtr.Zero;
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, Proc p, IntPtr hMod, uint tid);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

  public static void Install() {
    if (_hook != IntPtr.Zero) return;
    _proc = Hook;
    _hook = SetWindowsHookEx(13, _proc, GetModuleHandle(null), 0);
  }
  public static void Uninstall() {
    if (_hook != IntPtr.Zero) { UnhookWindowsHookEx(_hook); _hook = IntPtr.Zero; }
  }
  static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && wParam == (IntPtr)0x100) {
      if (Marshal.ReadInt32(lParam) == 0x1B) Pressed = true;
    }
    return CallNextHookEx(_hook, nCode, wParam, lParam);
  }
}

// 与插件的命名管道：插件是服务端，本进程是客户端。
// 上行（overlay→插件）：{"t":"ready"} / {"t":"pong","seq":n} / {"t":"abort"}
// 下行（插件→overlay）：{"t":"show"} / {"t":"hide"} / {"t":"move",...} /
//                        {"t":"thinking","on":true|false} / {"t":"ping","seq":n} / {"t":"quit"}
// 读线程只负责收包 + 回 pong，真正的 UI 操作全部塞进 Inbox，由 Tick 在 UI 线程执行。
public class PipeChannel {
  string name, logFile;
  NamedPipeClientStream pipe;
  StreamWriter writer;
  StreamReader reader;
  ConcurrentQueue<string> inbox = new ConcurrentQueue<string>();
  object wlock = new object();
  Thread thread;
  volatile bool ready, dead, stopping;

  public PipeChannel(string pipeName, string log) { name = pipeName; logFile = log; }

  public bool IsReady { get { return ready; } }
  public bool IsDead { get { return dead; } }
  public ConcurrentQueue<string> Inbox { get { return inbox; } }

  void Log(string m) {
    if (string.IsNullOrEmpty(logFile)) return;
    try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("HH:mm:ss.fff") + "] [pipe] " + m + "\r\n"); } catch { }
  }

  public void Start() {
    if (string.IsNullOrEmpty(name)) return;
    thread = new Thread(Run);
    thread.IsBackground = true;
    thread.Start();
  }

  public void Send(string line) {
    if (!ready || stopping) return;
    try {
      lock (wlock) { if (writer != null) writer.WriteLine(line); }
    } catch { }
  }

  void Run() {
    // C# 在这里现编现用，首次启动要 1~3 秒；给 20 秒窗口反复重连
    DateTime deadline = DateTime.Now.AddSeconds(20);
    while (!stopping) {
      try {
        pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.None);
        pipe.Connect(1000);
        break;
      } catch {
        if (DateTime.Now > deadline) { Log("connect timeout"); dead = true; return; }
        Thread.Sleep(250);
      }
    }
    if (stopping || pipe == null) return;
    try {
      writer = new StreamWriter(pipe, new UTF8Encoding(false));
      writer.AutoFlush = true;
      reader = new StreamReader(pipe, Encoding.UTF8);
      ready = true;
      Log("connected");
      Send("{\"t\":\"ready\"}");
      string line;
      while ((line = reader.ReadLine()) != null) {
        if (string.IsNullOrEmpty(line)) continue;
        if (line.IndexOf("\"ping\"") >= 0) {
          // 活性探针立刻回，不排在 UI 线程后面
          string seq = "0";
          Match m = Regex.Match(line, "\"seq\"\\s*:\\s*(\\d+)");
          if (m.Success) seq = m.Groups[1].Value;
          Send("{\"t\":\"pong\",\"seq\":" + seq + "}");
          continue;
        }
        inbox.Enqueue(line);
      }
    } catch (Exception ex) {
      Log("read error: " + ex.Message);
    }
    ready = false;
    dead = true;
    Log("disconnected");
  }

  public void Close() {
    stopping = true;
    try { if (writer != null) writer.Flush(); } catch { }
    try { if (pipe != null) pipe.Close(); } catch { }
    ready = false;
  }
}

// 动画主循环放在 C# 里：PowerShell 每帧解释脚本是卡顿的根源。
public class OverlayEngine {
  BorderLayer border; SpriteCursorLayer cursor; HudLayer hud;
  PipeChannel pipe;
  string cmdFile, abortFile, logFile, restoreScript;
  int idleMs, parentPid, abortExit;
  bool noHide, visible, cursorHidden, watchdogStarted;
  System.Windows.Forms.Timer timer;
  long lastSeq = -1;
  DateTime lastCmdAt = DateTime.Now;
  DateTime lastRealAt = DateTime.Now;
  double curX, curY, lastRealX, lastRealY;
  double fromX, fromY, toX, toY, ctrlX, ctrlY;
  bool animating; DateTime animStart; int animMs; bool animClick; int animTw, animTh;
  // 点击反馈：按下 → 保持 → 抬起回弹（不再是一压就立刻弹回）
  int pressPhase; DateTime pressStart; int pressHoldMs;
  double pressTarget = 0.085, pressOvershoot = 0.026;
  bool releasePending;
  bool magnetizing; DateTime magnetStart;
  int frame;
  double sway = 5, bob = 6, lift = 5, tilt = 2.5 * Math.PI / 180;
  bool thinking; DateTime thinkingStart;

  public OverlayEngine(BorderLayer b, SpriteCursorLayer c, HudLayer h, PipeChannel p,
      string cmd, string abort, string log, int idle, int parent,
      string restore, bool noHideCursor, int abortCode) {
    border = b; cursor = c; hud = h; pipe = p;
    cmdFile = cmd; abortFile = abort; logFile = log;
    restoreScript = restore;
    idleMs = idle; parentPid = parent; noHide = noHideCursor; abortExit = abortCode;
    OW.POINT p0;
    OW.GetCursorPos(out p0);
    curX = p0.X; curY = p0.Y; lastRealX = p0.X; lastRealY = p0.Y;
    timer = new System.Windows.Forms.Timer();
    timer.Interval = 16;
    timer.Tick += new EventHandler(Tick);
    AppDomain.CurrentDomain.ProcessExit += new EventHandler(OnProcessExit);
  }

  void OnProcessExit(object s, EventArgs e) { ShowCursorAgain(); }

  public void Start() { timer.Start(); EscHook.Install(); Log("engine started"); }
  public void Stop() {
    try { timer.Stop(); } catch { }
    try { EscHook.Uninstall(); } catch { }
  }

  void Log(string m) {
    if (string.IsNullOrEmpty(logFile)) return;
    try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("HH:mm:ss.fff") + "] " + m + "\r\n"); } catch { }
  }

  static long Lng(string s, string k, long d) {
    Match m = Regex.Match(s, "\"" + k + "\"\\s*:\\s*(-?\\d+)");
    if (!m.Success) return d;
    long v;
    if (long.TryParse(m.Groups[1].Value, out v)) return v;
    return d;
  }
  static double Dbl(string s, string k, double d) {
    Match m = Regex.Match(s, "\"" + k + "\"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)");
    if (!m.Success) return d;
    double v;
    if (double.TryParse(m.Groups[1].Value, System.Globalization.NumberStyles.Float,
        System.Globalization.CultureInfo.InvariantCulture, out v)) return v;
    return d;
  }
  static string Str(string s, string k) {
    Match m = Regex.Match(s, "\"" + k + "\"\\s*:\\s*\"([^\"]*)\"");
    return m.Success ? m.Groups[1].Value : "";
  }

  void StartWatchdog() {
    if (watchdogStarted || string.IsNullOrEmpty(restoreScript) || !File.Exists(restoreScript)) return;
    watchdogStarted = true;
    try {
      System.Diagnostics.ProcessStartInfo si = new System.Diagnostics.ProcessStartInfo();
      si.FileName = "powershell";
      si.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" +
                     restoreScript + "\" -WaitPid " + System.Diagnostics.Process.GetCurrentProcess().Id;
      si.UseShellExecute = false;
      si.CreateNoWindow = true;
      System.Diagnostics.Process.Start(si);
    } catch { }
  }

  // ShowCursor 只影响自己的输入队列，压不住别的窗口；真正隐藏要换系统光标。
  // 换成 32x32 全透明光标，退出/收起时 SPI_SETCURSORS 恢复。
  void HideCursor() {
    if (noHide || cursorHidden) return;
    try {
      int bytes = 32 * 32 / 8;
      byte[] andPlane = new byte[bytes];
      for (int i = 0; i < bytes; i++) andPlane[i] = 0xFF;
      byte[] xorPlane = new byte[bytes];
      uint[] ids = new uint[] {
        32512, 32513, 32514, 32515, 32516,
        32642, 32643, 32644, 32645, 32646, 32648, 32649,
        32650, 32651, 32671, 32672
      };
      foreach (uint id in ids) {
        IntPtr c = OW.CreateCursor(IntPtr.Zero, 0, 0, 32, 32, andPlane, xorPlane);
        if (c != IntPtr.Zero) OW.SetSystemCursor(c, id); // 所有权交给系统
      }
      cursorHidden = true;
      StartWatchdog();
      Log("system cursor hidden");
    } catch (Exception ex) {
      Log("hide cursor failed: " + ex.Message);
    }
  }

  void ShowCursorAgain() {
    if (!cursorHidden) return;
    try { OW.SystemParametersInfo(0x0057, 0, IntPtr.Zero, 0x02); } catch { } // SPI_SETCURSORS
    cursorHidden = false;
    Log("system cursor restored");
  }

  void ShowAll() {
    if (visible) return;
    Log("show");
    try { hud.CaptureBackdrop(hud.Left, hud.Top); hud.Draw(); } catch { }
    border.Show(); border.Raise(); border.PushAlpha(200);
    cursor.Show(); cursor.Raise(); cursor.Render();
    hud.Show(); hud.Raise();
    HideCursor();
    visible = true;
    lastCmdAt = DateTime.Now;
  }

  void HideAll() {
    if (!visible) return;
    Log("hide");
    try { border.Hide(); cursor.Hide(); hud.Hide(); } catch { }
    ShowCursorAgain();
    visible = false;
  }

  void Abort() {
    Log("abort by ESC");
    // 先走管道立刻告知插件（比等它下一次查文件快得多），文件仍然写一份做兜底
    if (pipe != null) pipe.Send("{\"t\":\"abort\"}");
    try {
      if (!string.IsNullOrEmpty(abortFile))
        File.WriteAllText(abortFile, DateTime.UtcNow.Ticks.ToString());
    } catch { }
    HideAll();
    Stop();
    try { border.Close(); } catch { }
    if (pipe != null) pipe.Close();
    // 必须真的退出进程：否则插件端 overlayProc 仍非空、不会再拉起新 overlay，
    // 光标恢复看门狗也会一直等这个僵尸进程（这就是“看门狗挡住”的根因）。
    try { System.Windows.Forms.Application.Exit(); } catch { }
    // 退出码是插件与 overlay 的「用户中止」约定；文件/管道任一丢失都还能认出来
    Environment.Exit(abortExit);
  }

  // ---- 点击反馈：按下 → 保持 → 抬起回弹 -------------------------------------
  void StartPress() {
    if (pressPhase == 1 || pressPhase == 2) return;
    pressPhase = 1;
    pressStart = DateTime.Now;
    // 插件如果已经先发了 release（动作跑得比动画快），按下就只做最短保持
    pressHoldMs = releasePending ? 110 : 210;
    releasePending = false;
  }

  void StartRelease() {
    if (pressPhase == 0) { releasePending = true; return; }
    if (pressPhase == 3) return;
    pressPhase = 3;
    pressStart = DateTime.Now;
  }

  double PressSquish() {
    if (pressPhase == 1) {
      double u = Math.Min((DateTime.Now - pressStart).TotalMilliseconds / 70.0, 1.0);
      if (u >= 1) { pressPhase = 2; pressStart = DateTime.Now; return pressTarget; }
      return pressTarget * (1 - Math.Pow(1 - u, 3));
    }
    if (pressPhase == 2) {
      if ((DateTime.Now - pressStart).TotalMilliseconds > pressHoldMs) { pressPhase = 3; pressStart = DateTime.Now; return pressTarget; }
      return pressTarget;
    }
    if (pressPhase == 3) {
      double u = Math.Min((DateTime.Now - pressStart).TotalMilliseconds / 240.0, 1.0);
      double e = 1 - Math.Pow(1 - u, 2);
      double s = pressTarget * (1 - e) - pressOvershoot * Math.Sin(Math.PI * u);
      if (u >= 1) { pressPhase = 0; return 0; }
      return s;
    }
    return 0;
  }

  // 管道与命令文件共用同一套指令解析：cmd / t 两种写法都认
  bool ApplyCmd(string raw) {
    string cmd = Str(raw, "cmd");
    if (string.IsNullOrEmpty(cmd)) cmd = Str(raw, "t");
    if (string.IsNullOrEmpty(cmd)) return false;
    Log("cmd " + cmd);
    if (cmd == "show") { ShowAll(); return false; }
    if (cmd == "hide") { HideAll(); return false; }
    if (cmd == "quit") { HideAll(); Stop(); border.Close(); return true; }
    if (cmd == "move") {
      Move(Dbl(raw, "x", curX), Dbl(raw, "y", curY), raw.Contains("\"click\":true"),
           (int)Dbl(raw, "tw", 0), (int)Dbl(raw, "th", 0), (int)Dbl(raw, "ms", 380));
      return false;
    }
    if (cmd == "release") { StartRelease(); return false; }
    if (cmd == "thinking") {
      bool nextThinking = raw.Contains("\"on\":true") || raw.Contains("\"on\": true");
      if (nextThinking && !thinking) thinkingStart = DateTime.Now;
      thinking = nextThinking;
      lastCmdAt = DateTime.Now;
    }
    return false;
  }

  void Move(double x, double y, bool click, int tw, int th, int ms) {
    ShowAll();
    if (ms <= 0) ms = 380;
    fromX = curX; fromY = curY; toX = x; toY = y;
    double dx = x - fromX, dy = y - fromY;
    double dist = Math.Sqrt(dx * dx + dy * dy);
    double px = -dy, py = dx;
    double pl = Math.Sqrt(px * px + py * py);
    if (pl > 0.01) { px /= pl; py /= pl; } else { px = 0; py = 0; }
    double arc = Math.Min(70.0, dist * 0.12);
    ctrlX = (fromX + toX) / 2 + px * arc;
    ctrlY = (fromY + toY) / 2 + py * arc;
    animStart = DateTime.Now; animMs = ms;
    animClick = click; animTw = tw; animTh = th;
    animating = true;
    lastCmdAt = DateTime.Now;
  }

  void Tick(object sender, EventArgs e) {
    try { TickInner(); } catch (Exception ex) { Log("tick error: " + ex.Message); }
  }

  void TickInner() {
    if (visible && EscHook.Pressed) { EscHook.Pressed = false; Abort(); return; }

    // 管道指令（实时）：读线程只入队，UI 操作统一在这里做
    if (pipe != null) {
      int guard = 0;
      string incoming;
      while (guard < 64) {
        guard++;
        if (!pipe.Inbox.TryDequeue(out incoming)) break;
        if (ApplyCmd(incoming)) return;
      }
    }

    if (!string.IsNullOrEmpty(cmdFile)) {
      try {
        if (File.Exists(cmdFile)) {
          string raw = File.ReadAllText(cmdFile);
          long seq = Lng(raw, "seq", 0);
          if (seq != lastSeq) {
            lastSeq = seq;
            if (ApplyCmd(raw)) return;
          }
        }
      } catch { }
    }

    if (visible) {
      bool moved = false;
      double fx = 0, fy = 0;

      if (animating) {
        double t = (DateTime.Now - animStart).TotalMilliseconds / animMs;
        if (t > 1) t = 1;
        double e = 1 - Math.Pow(1 - t, 3);
        double u = 1 - e;
        double px = u * u * fromX + 2 * u * e * ctrlX + e * e * toX;
        double py = u * u * fromY + 2 * u * e * ctrlY + e * e * toY;
        double vx = 2 * u * (ctrlX - fromX) + 2 * e * (toX - ctrlX);
        double vy = 2 * u * (ctrlY - fromY) + 2 * e * (toY - ctrlY);
        double ang = Math.Atan2(vy, vx) * 180 / Math.PI;
        double upright = Math.Min(1, (1 - t) * 2.5);
        double hdg = ang * upright;
        if (hdg > 22) hdg = 22;
        if (hdg < -22) hdg = -22;
        cursor.HeadingDeg = hdg;
        curX = px; curY = py;
        double speed = Math.Sqrt(vx * vx + vy * vy);
        cursor.SpeedGlow = Math.Min(1, speed / 30.0) * Math.Sin(t * Math.PI);
        if (speed > 0.5) cursor.GlowAngle = Math.Atan2(vy, vx);
        if (t >= 1) {
          animating = false;
          cursor.SpeedGlow = 0;
          if (animClick) StartPress();
          if (animTw > 0 && animTh > 0) {
            magnetizing = true; magnetStart = DateTime.Now;
            cursor.Target = new Rectangle((int)(toX - animTw / 2), (int)(toY - animTh / 2), animTw, animTh);
          }
        }
        moved = true;
      } else {
        if ((DateTime.Now - lastCmdAt).TotalMilliseconds > 700) {
          OW.POINT p;
          if (OW.GetCursorPos(out p)) {
            if (p.X != lastRealX || p.Y != lastRealY) {
              lastRealX = p.X; lastRealY = p.Y;
              lastRealAt = DateTime.Now;
              curX = p.X; curY = p.Y;
            }
          }
        }
        bool stationary = (DateTime.Now - lastRealAt).TotalMilliseconds > 350;
        if (stationary) {
          double secs = (DateTime.Now - lastCmdAt).TotalSeconds;
          double angle = ((secs % 4.0) / 4.0) * 2 * Math.PI;
          fx = sway * Math.Sin(angle);
          fy = bob * Math.Cos(angle) - lift;
          cursor.HeadingDeg = (tilt * Math.Cos(angle)) * 180 / Math.PI;
          if (thinking) {
            // 平滑的“思考微震”：两个正弦叠加，幅度小、无跳变，像在斟酌而不是震动
            double jt = (DateTime.Now - thinkingStart).TotalSeconds;
            fx += 1.6 * Math.Sin(jt * 2 * Math.PI * 2.4) + 0.6 * Math.Sin(jt * 2 * Math.PI * 5.7);
            fy += 1.6 * Math.Cos(jt * 2 * Math.PI * 2.1) + 0.6 * Math.Cos(jt * 2 * Math.PI * 6.3);
          }
        } else {
          cursor.HeadingDeg = 0;
        }
        cursor.SpeedGlow = 0;
        moved = true;
      }

      PointF hs = cursor.Hotspot;
      cursor.Left = (int)(curX + fx - hs.X);
      cursor.Top = (int)(curY + fy - hs.Y);

      // 按下 → 保持 → 抬起回弹（插件在动作结束后发 release 才抬起，超时也会自动抬起）
      cursor.Squish = PressSquish();

      if (magnetizing) {
        double age = (DateTime.Now - magnetStart).TotalSeconds;
        if (age < 0.7) cursor.MagnetGlow = 1 - age / 0.7;
        else { magnetizing = false; cursor.MagnetGlow = 0; cursor.Target = Rectangle.Empty; }
      }

      cursor.AuraAlpha = 0.40 + 0.14 * (0.5 + 0.5 * Math.Sin((DateTime.Now - lastCmdAt).TotalSeconds * 2.2));
      if (moved || pressPhase != 0 || magnetizing) cursor.Render();

      // 全屏层每帧重传很贵，呼吸只做 2fps
      if (frame % 30 == 0) {
        double pulse = 0.5 + 0.5 * Math.Sin((DateTime.Now - lastCmdAt).TotalSeconds * 1.7);
        border.PushAlpha((byte)(150 + 75 * pulse));
      }
      if (frame % 120 == 0) { border.Raise(); cursor.Raise(); hud.Raise(); }

      if (!thinking && (DateTime.Now - lastCmdAt).TotalMilliseconds > idleMs) HideAll();
    }

    if (parentPid > 0 && frame % 60 == 0) {
      bool alive = true;
      try { System.Diagnostics.Process.GetProcessById(parentPid); } catch { alive = false; }
      if (!alive) { HideAll(); Stop(); border.Close(); if (pipe != null) pipe.Close(); return; }
    }
    frame++;
  }
}
'@

Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Core

# ---- 尺寸 -------------------------------------------------------------------
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

$pad = 58
$cursorSize = $DisplaySize + $pad * 2
$hotspotInForm = New-Object System.Drawing.PointF ([single]($hotX * $DisplaySize + $pad)), ([single]($hotY * $DisplaySize + $pad))

$startPt = New-Object OW+POINT
[void][OW]::GetCursorPos([ref]$startPt)

$spriteImg = [System.Drawing.Image]::FromFile($Sprite)

$border = New-Object BorderLayer $vs.Width, $vs.Height, $vs.Left, $vs.Top
$border.Draw($fill)

$cursor = New-Object SpriteCursorLayer $cursorSize, $cursorSize, ($startPt.X - [int]$hotspotInForm.X), ($startPt.Y - [int]$hotspotInForm.Y)
$cursor.Sprite = [System.Drawing.Image]$spriteImg
$cursor.HotXRatio = [single]$hotX
$cursor.HotYRatio = [single]$hotY
$cursor.DisplaySize = $DisplaySize
$cursor.Hotspot = $hotspotInForm
$cursor.Fill = $fill
$blurImg = [Sfx]::Blur($spriteImg, 26)
$cursor.BlurSprite = [System.Drawing.Image]$blurImg
$cursor.Render()

$hudW = 446
$hudH = 46
$hud = New-Object HudLayer $hudW, $hudH, ([int](($primary.Width - $hudW) / 2)), ($primary.Top + 18)
$hud.Accent = [System.Drawing.Color]::FromArgb($ACCENT[0], $ACCENT[1], $ACCENT[2])
$hud.SetTheme($sysLight)

# 用主程序内嵌的 MiSans VF，保证同字体
$fontPath = Join-Path $root "MiSans.ttf"
if (Test-Path -LiteralPath $fontPath) {
  try {
    $pfc = New-Object System.Drawing.Text.PrivateFontCollection
    $pfc.AddFontFile($fontPath)
    $famSemi = $pfc.Families | Where-Object { $_.Name -eq 'MiSans VF Semibold' } | Select-Object -First 1
    $famReg = $pfc.Families | Where-Object { $_.Name -eq 'MiSans VF Regular' } | Select-Object -First 1
    if (-not $famReg) { $famReg = $pfc.Families | Select-Object -First 1 }
    if (-not $famSemi) { $famSemi = $famReg }
    $hud.SetFamilies($famSemi, $famReg)
    $script:pfc = $pfc
  } catch {
    Log ("font load failed: " + $_.Exception.Message)
  }
}
$hud.Draw()

# ---- 预览导出 ---------------------------------------------------------------
if ($DumpPath) {
  try { $hud.CaptureBackdrop($hud.Left, $hud.Top); $hud.Draw() } catch { }
  $sheet = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
  $g = [System.Drawing.Graphics]::FromImage($sheet)
  $g.Clear([System.Drawing.Color]::FromArgb(255, 16, 18, 22))
  $g.DrawImage($border.Canvas, 0, 0)
  $g.DrawImage($hud.Canvas, $hud.Left - $vs.Left, $hud.Top - $vs.Top)
  $g.DrawImage($cursor.Canvas, ($startPt.X - [int]$hotspotInForm.X - $vs.Left), ($startPt.Y - [int]$hotspotInForm.Y - $vs.Top))
  $g.Dispose()
  $sheet.Save($DumpPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $sheet.Dispose()
  $border.Dispose(); $cursor.Dispose(); $hud.Dispose(); $spriteImg.Dispose(); $blurImg.Dispose()
  Write-Output '{"ok":true,"dump":true}'
  exit 0
}

# ---- 常驻接管引擎（动画主循环在 C# 里，PowerShell 只负责创建）----------------
$restoreScript = Join-Path $root "cursor-restore.ps1"

# 命名管道：插件是服务端，这里主动连；连不上就只走 CmdFile（旧行为）
$pipeChannel = $null
if ($PipeName) {
  try {
    $pipeChannel = New-Object -TypeName PipeChannel -ArgumentList @($PipeName, $LogFile)
    $pipeChannel.Start()
  } catch {
    Log ("pipe init failed: " + $_.Exception.Message)
    $pipeChannel = $null
  }
}

$engine = New-Object OverlayEngine -ArgumentList @(
  $border, $cursor, $hud, $pipeChannel,
  $CmdFile, $AbortFile, $LogFile,
  $IdleMs, $ParentPid, $restoreScript, [bool]$NoHideCursor, $AbortExitCode
)
$engine.Start()

try {
  [System.Windows.Forms.Application]::Run($border)
} finally {
  $engine.Stop()
  if ($pipeChannel) { $pipeChannel.Close() }
  $blurImg.Dispose()
  $spriteImg.Dispose()
  $cursor.Dispose()
  if ($hud.Backdrop) { $hud.Backdrop.Dispose() }
  $hud.Dispose()
  $border.Dispose()
}