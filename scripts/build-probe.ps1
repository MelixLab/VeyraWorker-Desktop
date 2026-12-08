Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$root = "C:\Users\MEMZ-UAC\Desktop\VeyraWork\meowcode-tauri"
$exe = "$root\probe-target.exe"
$src = "$root\scripts\probe-target.cs"

$code = @'
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

public class ProbeForm : Form {
  public int Clicks = 0;
  public Button Target;
  public Label Status;
  string countFile;

  public ProbeForm(string countPath) {
    countFile = countPath;
    Text = "UIA Probe Target";
    Width = 460;
    Height = 280;
    StartPosition = FormStartPosition.Manual;
    Location = new Point(240, 240);
    BackColor = Color.FromArgb(30, 32, 36);

    Target = new Button();
    Target.Text = "Click Me";
    Target.Name = "probeButton";
    Target.Left = 40;
    Target.Top = 60;
    Target.Width = 150;
    Target.Height = 48;
    Target.Click += delegate { Clicks++; UpdateStatus(); };
    Controls.Add(Target);

    Status = new Label();
    Status.Text = "clicks: 0";
    Status.Name = "probeStatus";
    Status.Left = 40;
    Status.Top = 140;
    Status.Width = 360;
    Status.Height = 30;
    Status.ForeColor = Color.White;
    Controls.Add(Status);
  }

  public void UpdateStatus() {
    Status.Text = "clicks: " + Clicks;
    try { File.WriteAllText(countFile, Clicks.ToString()); } catch { }
  }

  public static void Main(string[] args) {
    string hwndFile = args.Length > 0 ? args[0] : "probe-hwnd.txt";
    string countFile = args.Length > 1 ? args[1] : "probe-count.txt";
    int lifetime = args.Length > 2 ? int.Parse(args[2]) : 60000;

    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);

    ProbeForm f = new ProbeForm(countFile);
    f.Shown += delegate {
      try { File.WriteAllText(hwndFile, f.Handle.ToInt64().ToString()); } catch { }
    };

    Timer t = new Timer();
    t.Interval = lifetime;
    t.Tick += delegate { t.Stop(); f.Close(); };
    t.Start();

    Application.Run(f);
  }
}
'@

Set-Content -Path $src -Value $code -Encoding UTF8

$refs = @(
  "System.Windows.Forms.dll",
  "System.Drawing.dll",
  "System.dll"
)

Add-Type -Path $src -OutputAssembly $exe -OutputType WindowsApplication -ReferencedAssemblies $refs -ErrorAction Stop
Write-Output ("built: " + $exe)
dir /b $exe
