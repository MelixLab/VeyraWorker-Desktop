Add-Type -AssemblyName System.Drawing

$root = "C:\Users\MEMZ-UAC\Desktop\VeyraWork\meowcode-tauri"
$exe = "$root\probe-native.exe"
$src = "$root\scripts\probe-native.cs"

$code = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class NativeProbe {
  // --- Win32 ---
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  static extern IntPtr CreateWindowExW(int exStyle, string cls, string name, int style,
    int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
  [DllImport("user32.dll")] static extern bool PostQuitMessage(int code);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr cb);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandleW(string name);
  [DllImport("user32.dll")] static extern IntPtr SetWindowTextW(IntPtr h, string t);

  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint msg; public IntPtr wParam, lParam; public uint time; public int ptX, ptY; }

  delegate IntPtr WndProc(IntPtr h, uint m, IntPtr w, IntPtr l);

  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct WNDCLASS {
    public uint style;
    public WndProc lpfnWndProc;
    public int cbClsExtra, cbWndExtra;
    public IntPtr hInstance, hIcon, hCursor, hbrBackground;
    public string lpszMenuName, lpszClassName;
  }

  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  static extern ushort RegisterClassW(ref WNDCLASS wc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateSolidBrush(uint color);

  const uint WM_DESTROY = 0x0002;
  const uint WM_COMMAND = 0x0111;
  const uint WM_TIMER = 0x0113;
  const int WS_OVERLAPPEDWINDOW = 0x00CF0000;
  const int WS_CHILD = 0x40000000;
  const int WS_VISIBLE = 0x10000000;
  const int WS_TABSTOP = 0x00010000;
  const int BS_PUSHBUTTON = 0x00000000;
  const int BN_CLICKED = 0;

  static IntPtr btn = IntPtr.Zero;
  static int clicks = 0;
  static string countFile;

  static IntPtr Proc(IntPtr h, uint m, IntPtr w, IntPtr l) {
    if (m == WM_COMMAND) {
      int id = (int)(w.ToInt64() & 0xFFFF);
      int code = (int)((w.ToInt64() >> 16) & 0xFFFF);
      if (id == 1001 && code == BN_CLICKED) {
        clicks++;
        try { File.WriteAllText(countFile, clicks.ToString()); } catch { }
        return IntPtr.Zero;
      }
    }
    if (m == WM_TIMER) {
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    if (m == WM_DESTROY) {
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    return DefWindowProc(h, m, w, l);
  }

  public static void Main(string[] args) {
    string hwndFile = args.Length > 0 ? args[0] : "probe-hwnd.txt";
    countFile = args.Length > 1 ? args[1] : "probe-count.txt";
    int lifetime = args.Length > 2 ? int.Parse(args[2]) : 60000;
    try { File.WriteAllText(countFile, "0"); } catch { }

    IntPtr inst = GetModuleHandleW(null);

    WNDCLASS wc = new WNDCLASS();
    wc.lpfnWndProc = Proc;
    wc.hInstance = inst;
    wc.lpszClassName = "VeyraProbeWindow";
    wc.hbrBackground = CreateSolidBrush(0x00202020);
    RegisterClassW(ref wc);

    IntPtr hwnd = CreateWindowExW(0, "VeyraProbeWindow", "UIA Probe Target",
      WS_OVERLAPPEDWINDOW, 240, 240, 460, 300, IntPtr.Zero, IntPtr.Zero, inst, IntPtr.Zero);

    // A real Win32 BUTTON control: MSAA-backed, so UIA exposes InvokePattern.
    btn = CreateWindowExW(0, "Button", "Click Me",
      WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
      40, 60, 150, 48, hwnd, (IntPtr)1001, inst, IntPtr.Zero);

    ShowWindow(hwnd, 1);
    try { File.WriteAllText(hwndFile, hwnd.ToInt64().ToString()); } catch { }

    SetTimer(hwnd, (IntPtr)1, (uint)lifetime, IntPtr.Zero);

    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      TranslateMessage(ref msg);
      DispatchMessage(ref msg);
    }
  }
}
'@

Set-Content -Path $src -Value $code -Encoding UTF8

Add-Type -Path $src -OutputAssembly $exe -OutputType WindowsApplication -ReferencedAssemblies @(
  "System.dll", "System.Windows.Forms.dll", "System.Drawing.dll"
) -ErrorAction Stop

Write-Output ("built: " + $exe)
Write-Output ("exists: " + (Test-Path $exe))
