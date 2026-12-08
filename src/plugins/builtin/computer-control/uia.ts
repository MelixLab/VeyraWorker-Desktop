// @ts-nocheck —— 从 VeyraWorker 直接移植的 UIA 驱动（原为 .mjs），保持原样不改写
/**
 * 电脑操作能力（Windows UI Automation）。
 *
 * 走系统的无障碍接口（UIAutomation），不是模拟键鼠盲点：
 *   1. 先 tree 拿到窗口的可访问性树（每个控件都有序号、类型、名字、位置）；
 *   2. 再 act 指定序号做 invoke / set_value / select / toggle / focus / click。
 * 这样对 QQ、资源管理器、浏览器这类标准控件都是"点对位置"，不会点歪。
 *
 * PowerShell 只当执行器：脚本用 UTF-16LE + base64（-EncodedCommand）传，
 * 避免任何引号/换行在 cmd 里被吃掉。
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PS_PRELUDE = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes | Out-Null
$ErrorActionPreference = 'Stop'
function Emit($obj) { $obj | ConvertTo-Json -Depth 6 -Compress }
`;

function runPowerShell(script, timeoutMs = 40_000) {
	return new Promise((resolve) => {
		const encoded = Buffer.from(script, 'utf16le').toString('base64');
		const child = spawn(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
			{ windowsHide: true }
		);

		let stdout = '';
		let stderr = '';
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				/* 已经退出 */
			}
		}, timeoutMs);

		child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
		child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ code, stderr, stdout });
		});
	});
}

function parseJson(text) {
	const trimmed = text.trim();

	if (!trimmed) return null;

	try {
		return JSON.parse(trimmed);
	} catch {
		/* 多行输出时取最后一段 JSON */
		const lines = trimmed.split(/\r?\n/).filter(Boolean);

		for (let i = lines.length - 1; i >= 0; i -= 1) {
			try {
				return JSON.parse(lines[i]);
			} catch {
				/* 继续往前找 */
			}
		}

		return null;
	}
}

/** 按标题片段或 hwnd 找到窗口，返回 PowerShell 里可直接用的变量初始化语句 */
function windowLookupScript(window) {
	const w = String(window ?? '').trim();

	if (/^\d+$/.test(w)) {
		return `
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty, [int]${w})
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
`;
	}

	const escaped = w.replace(/'/g, "''");

	return `
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$win = $null
foreach ($candidate in $wins) {
  try { if ($candidate.Current.Name -like '*${escaped}*') { $win = $candidate; break } } catch {}
}
`;
}

const TREE_SCRIPT = (window, limit) => `
${PS_PRELUDE}
${windowLookupScript(window)}
if ($null -eq $win) { Emit @{ error = 'window-not-found' }; exit 0 }

$nodes = New-Object System.Collections.ArrayList
function Walk($el, $depth) {
  if ($nodes.Count -ge ${limit}) { return }
  try { if ($el.Current.IsOffscreen) { return } } catch { return }

  $type = ''
  try { $type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','' } catch {}

  $name = ''
  try { $name = ($el.Current.Name -replace '\\s+',' ').Trim() } catch {}
  $aid = ''
  try { $aid = $el.Current.AutomationId } catch {}

  $rect = $null
  try { $rect = $el.Current.BoundingRectangle } catch {}

  if (($name -or $aid) -and $type) {
    [void]$nodes.Add([pscustomobject]@{
      type = $type
      name = $name
      aid = $aid
      x = [int]$rect.X
      y = [int]$rect.Y
      w = [int]$rect.Width
      h = [int]$rect.Height
      enabled = [bool]$el.Current.IsEnabled
    })
  }

  try { $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker } catch { $walker = $null }
  if ($null -eq $walker) { return }

  $child = $walker.GetFirstChild($el)
  while ($null -ne $child) {
    Walk $child ($depth + 1)
    if ($nodes.Count -ge ${limit}) { return }
    $child = $walker.GetNextSibling($child)
  }
}

Walk $win 0
Emit @{ title = $win.Current.Name; hwnd = [int]$win.Current.NativeWindowHandle; nodes = $nodes }
`;

const WINDOWS_SCRIPT = `
${PS_PRELUDE}
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
$out = New-Object System.Collections.ArrayList
foreach ($w in $wins) {
  try {
    $r = $w.Current.BoundingRectangle
    if ([int]$r.Width -le 0) { continue }
    [void]$out.Add([pscustomobject]@{
      title = $w.Current.Name
      hwnd = [int]$w.Current.NativeWindowHandle
      pid = [int]$w.Current.ProcessId
      class = $w.Current.ClassName
      x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height
    })
  } catch {}
}
Emit @{ windows = $out }
`;

const ACT_SCRIPT = (window, index, kind, value) => `
${PS_PRELUDE}
${windowLookupScript(window)}
if ($null -eq $win) { Emit @{ error = 'window-not-found' }; exit 0 }

$nodes = New-Object System.Collections.ArrayList
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function Walk($el, $depth) {
  if ($nodes.Count -gt ${index}) { return }
  try { if ($el.Current.IsOffscreen) { return } } catch { return }
  $type = ''
  try { $type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','' } catch {}
  $name = ''
  try { $name = ($el.Current.Name -replace '\\s+',' ').Trim() } catch {}
  $aid = ''
  try { $aid = $el.Current.AutomationId } catch {}
  if (($name -or $aid) -and $type) { [void]$nodes.Add($el) }
  $child = $walker.GetFirstChild($el)
  while ($null -ne $child) {
    Walk $child ($depth + 1)
    if ($nodes.Count -gt ${index}) { return }
    $child = $walker.GetNextSibling($child)
  }
}
Walk $win 0

if ($nodes.Count -le ${index}) { Emit @{ error = 'index-out-of-range'; count = $nodes.Count }; exit 0 }
$el = $nodes[${index}]

try {
  switch ('${kind}') {
    'invoke' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $p.Invoke()
    }
    'select' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
      $p.Select()
    }
    'toggle' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      $p.Toggle()
    }
    'set_value' {
      $p = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $p.SetValue(@'
${String(value ?? '').replace(/'@/g, "'@ '")}
'@)
    }
    'focus' {
      $el.SetFocus()
    }
    'click' {
      $r = $el.Current.BoundingRectangle
      $x = [int]($r.X + $r.Width / 2)
      $y = [int]($r.Y + $r.Height / 2)
      Add-Type -Namespace Win32 -Name Mouse -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);'
      [Win32.Mouse]::SetCursorPos($x, $y) | Out-Null
      Start-Sleep -Milliseconds 60
      [Win32.Mouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [Win32.Mouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    }
    default { Emit @{ error = 'unknown-action' }; exit 0 }
  }
  Emit @{ ok = $true; name = $el.Current.Name; type = ($el.Current.ControlType.ProgrammaticName -replace '^ControlType\\.','') }
} catch {
  Emit @{ error = $_.Exception.Message }
}
`;

const CLICK_AT_SCRIPT = (x, y, double) => `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Win32 -Name Mouse -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);'
[Win32.Mouse]::SetCursorPos(${x}, ${y}) | Out-Null
Start-Sleep -Milliseconds 80
[Win32.Mouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
[Win32.Mouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
$double = ${double ? '$true' : '$false'}
if ($double) {
  Start-Sleep -Milliseconds 60
  [Win32.Mouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  [Win32.Mouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
}
@{ ok = $true; x = ${x}; y = ${y} } | ConvertTo-Json -Compress
`;

const TYPE_TEXT_SCRIPT = (text) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
[System.Windows.Forms.SendKeys]::SendWait(@'
${String(text ?? '').replace(/'@/g, "'@ '")}
'@)
@{ ok = $true } | ConvertTo-Json -Compress
`;

const KEYS_SCRIPT = (window, keys) => `
${PS_PRELUDE}
Add-Type -AssemblyName System.Windows.Forms | Out-Null
${windowLookupScript(window)}
if ($null -eq $win) { Emit @{ error = 'window-not-found' }; exit 0 }
$hwnd = [int]$win.Current.NativeWindowHandle
try { $win.SetFocus() } catch {}
try { (New-Object -ComObject WScript.Shell).AppActivate($hwnd) | Out-Null } catch {}
Start-Sleep -Milliseconds 200
[System.Windows.Forms.SendKeys]::SendWait(@'
${String(keys ?? '').replace(/'@/g, "'@ '")}
'@)
Emit @{ ok = $true; hwnd = $hwnd }
`;

const LAUNCH_SCRIPT = (path, args) => `
$ErrorActionPreference = 'Stop'
try {
  if ('${args}') { Start-Process -FilePath '${path.replace(/'/g, "''")}' -ArgumentList '${args.replace(/'/g, "''")}' | Out-Null }
  else { Start-Process -FilePath '${path.replace(/'/g, "''")}' | Out-Null }
  @{ ok = $true } | ConvertTo-Json -Compress
} catch {
  @{ error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`;

const SHOT_SCRIPT = (window, outPath) => `
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing,System.Windows.Forms | Out-Null
${windowLookupScript(window)}
if ($null -eq $win) { @{ error = 'window-not-found' } | ConvertTo-Json -Compress; exit 0 }
$r = $win.Current.BoundingRectangle
$w = [int]$r.Width; $h = [int]$r.Height
if ($w -le 0 -or $h -le 0) { @{ error = 'window-not-visible' } | ConvertTo-Json -Compress; exit 0 }
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
$bmp.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
@{ ok = $true; path = '${outPath.replace(/'/g, "''")}'; w = $w; h = $h } | ConvertTo-Json -Compress
`;

function formatTree(result) {
	if (!result || result.error) return `读取失败：${result?.error ?? '没有结果'}`;

	const nodes = Array.isArray(result.nodes) ? result.nodes : [];

	if (!nodes.length) return `窗口「${result.title}」里没有可访问控件（可能是不响应 UIA 的程序）。`;

	const lines = nodes.map((node, index) => {
		const label = node.name ? node.name.slice(0, 60) : `#${node.aid || '?'}`;
		const extra = node.aid && node.name ? ` (${node.aid})` : '';
		const state = node.enabled === false ? ' [disabled]' : '';

		return `${index}. ${node.type} "${label}"${extra}${state} @${node.x},${node.y} ${node.w}x${node.h}`;
	});

	const header = `窗口「${result.title}」(hwnd=${result.hwnd})，共 ${nodes.length} 个控件：`;

	return `${header}\n${lines.join('\n')}`;
}

export async function computerAction(input) {
	const action = String(input?.action ?? '').toLowerCase();
	const window = input?.window ?? '';
	const index = Number(input?.index ?? -1);
	const value = input?.value ?? '';
	const keys = input?.keys ?? '';

	if (action === 'windows') {
		const { stdout } = await runPowerShell(WINDOWS_SCRIPT);

		return formatWindows(parseJson(stdout));
	}

	if (action === 'tree') {
		const limit = Math.min(400, Math.max(20, Number(input?.limit ?? 200)));
		const { stdout } = await runPowerShell(TREE_SCRIPT(window, limit));

		return formatTree(parseJson(stdout));
	}

	if (action === 'act') {
		const kind = String(input?.kind ?? 'invoke').toLowerCase();

		if (!Number.isInteger(index) || index < 0) return '需要 index（tree 结果里的序号）';

		const { stdout } = await runPowerShell(ACT_SCRIPT(window, index, kind, value));
		const result = parseJson(stdout);

		if (!result) return '操作没有返回结果（可能超时）';
		if (result.error) return `操作失败：${result.error}`;

		return `已${kindLabel(kind)}：${result.type} "${result.name}"`;
	}

	if (action === 'keys') {
		if (!keys) return '需要 keys，例如 "^a" 或 "{ENTER}"（SendKeys 语法）';

		const { stdout } = await runPowerShell(KEYS_SCRIPT(window, keys));
		const result = parseJson(stdout);

		return result?.error ? `发送失败：${result.error}` : `已向窗口发送按键：${keys}`;
	}

	if (action === 'click_at') {
		const x = Number(input?.x);
		const y = Number(input?.y);

		if (!Number.isFinite(x) || !Number.isFinite(y)) return '需要 x / y（屏幕绝对坐标）';

		const { stdout } = await runPowerShell(CLICK_AT_SCRIPT(Math.round(x), Math.round(y), Boolean(input?.double)));
		const result = parseJson(stdout);

		return result?.error ? `点击失败：${result.error}` : `已在 (${Math.round(x)}, ${Math.round(y)}) 点击`;
	}

	if (action === 'type_text') {
		const text = String(input?.text ?? input?.value ?? '');

		if (!text) return '需要 text';

		const { stdout } = await runPowerShell(TYPE_TEXT_SCRIPT(text));

		return parseJson(stdout)?.error ? '输入失败' : `已输入 ${text.length} 个字符`;
	}

	if (action === 'launch') {
		const target = String(input?.path ?? input?.value ?? '').trim();

		if (!target) return '需要 path（要启动的程序）';

		const { stdout } = await runPowerShell(LAUNCH_SCRIPT(target, String(input?.args ?? '')));

		return parseJson(stdout)?.error ? `启动失败：${parseJson(stdout).error}` : `已启动：${target}`;
	}

	if (action === 'screenshot') {
		const workspace = String(input?.cwd ?? process.cwd());
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const outPath = join(workspace, '.veyra', 'shots', `${stamp}.png`);

		mkdirSync(dirname(outPath), { recursive: true });

		const { stdout } = await runPowerShell(SHOT_SCRIPT(window, outPath), 60_000);
		const result = parseJson(stdout);

		if (!result || result.error) return `截图失败：${result?.error ?? '没有结果'}`;

		return `已截图：${result.path}（${result.w}x${result.h}）\n需要看内容可以用 read_file 读这个路径。`;
	}

	return `未知 action：${action}`;
}

function kindLabel(kind) {
	return (
		{
			click: '点击',
			focus: '聚焦',
			invoke: '执行',
			select: '选中',
			set_value: '写入',
			toggle: '切换'
		}[kind] ?? kind
	);
}

function formatWindows(result) {
	const windows = Array.isArray(result?.windows) ? result.windows : [];

	if (!windows.length) return '没有找到可见窗口。';

	return [
		`当前可见窗口 ${windows.length} 个：`,
		...windows.map(
			(w, i) => `${i + 1}. ${w.title || '(无标题)'} [hwnd=${w.hwnd}] ${w.class} @${w.x},${w.y} ${w.w}x${w.h}`
		),
		'',
		'用 computer(tree, window=标题片段或 hwnd) 看里面的控件。'
	].join('\n');
}
