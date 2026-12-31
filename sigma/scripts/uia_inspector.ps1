param(
  [string]$AppHint = '',
  [int]$MaxElements = 320
)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class SigmaScreenMetrics {
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
'@

try { [void][SigmaScreenMetrics]::SetProcessDpiAwareness(2) } catch { try { [void][SigmaScreenMetrics]::SetProcessDPIAware() } catch {} }

$screenW = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(0))
$screenH = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(1))
$virtLeft = [SigmaScreenMetrics]::GetSystemMetrics(76)
$virtTop = [SigmaScreenMetrics]::GetSystemMetrics(77)
$virtW = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(78))
$virtH = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(79))
$sysDpi = 96
try { $sysDpi = [int][SigmaScreenMetrics]::GetDpiForSystem() } catch {}
if ($sysDpi -le 0) { $sysDpi = 96 }
$dpiScale = [Math]::Round($sysDpi / 96.0, 2)

$root = [System.Windows.Automation.AutomationElement]::RootElement
$targetWin = $null
$bestDescCount = -1
$hint = ($AppHint -replace '[^\w .-]', '').Trim()

$keepTypes = @{
  'ControlType.Button'     = $true
  'ControlType.ListItem'   = $true
  'ControlType.Hyperlink'  = $true
  'ControlType.MenuItem'   = $true
  'ControlType.Edit'       = $true
  'ControlType.TabItem'    = $true
  'ControlType.Text'       = $true
  'ControlType.Group'      = $true
  'ControlType.TreeItem'   = $true
  'ControlType.CheckBox'   = $true
  'ControlType.ComboBox'   = $true
  'ControlType.Custom'     = $true
  'ControlType.DataItem'   = $true
}

$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)

function Select-RichestWindow {
  param([string]$HintStr)
  $fgHwnd = [SigmaScreenMetrics]::GetForegroundWindow()
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $hintLower = $HintStr.ToLowerInvariant()
  $bestWin = $null
  $bestAll = $null
  $bestScore = -1

  # Track WhatsApp parent PIDs so child msedgewebview2 windows also match when HintStr is whatsapp
  $waPids = @()
  if ($hintLower -eq 'whatsapp') {
    $waPids = @(Get-Process | Where-Object { $_.ProcessName -match '^WhatsApp' } | ForEach-Object { [int]$_.Id })
  }

  foreach ($w in $wins) {
    if ($w.Current.IsOffscreen) { continue }
    $wn = ([string]$w.Current.Name).Trim()
    $wp = [int]$w.Current.ProcessId
    $pname = ''
    try { $pname = (Get-Process -Id $wp -ErrorAction SilentlyContinue).ProcessName.ToLowerInvariant() } catch {}

    $matchesHint = $false
    if (-not $hintLower) {
      if ([IntPtr]$w.Current.NativeWindowHandle -eq $fgHwnd) { $matchesHint = $true }
    } else {
      if (($pname -and $pname -like "*$hintLower*") -or ($wn -and $wn.ToLowerInvariant() -like "*$hintLower*")) {
        $matchesHint = $true
      } elseif ($hintLower -eq 'whatsapp' -and $pname -eq 'msedgewebview2') {
        $ppid = 0
        try {
          $ppid = [int](Get-CimInstance Win32_Process -Filter "ProcessId = $wp" -ErrorAction SilentlyContinue).ParentProcessId
        } catch {}
        if ($waPids -contains $ppid -or $wn -match 'WhatsApp') { $matchesHint = $true }
      }
    }

    if (-not $matchesHint) { continue }
    $rc = $w.Current.BoundingRectangle
    if (-not $rc -or $rc.IsEmpty -or $rc.Width -lt 160 -or $rc.Height -lt 120) { continue }

    $desc = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $cnt = if ($desc) { [int]$desc.Count } else { 0 }
    # Prefer the matching window that actually exposes UI elements (e.g., WebView2 host over empty ApplicationFrameWindow wrapper)
    $score = $cnt + $(if ([IntPtr]$w.Current.NativeWindowHandle -eq $fgHwnd -and $cnt -gt 12) { 5000 } else { 0 })
    if ($score -gt $bestScore) {
      $bestScore = $score
      $bestWin = $w
      $bestAll = $desc
    }
  }
  return @{ win = $bestWin; all = $bestAll }
}

$picked = Select-RichestWindow -HintStr $hint
$targetWin = $picked.win
$all = $picked.all

if (-not $targetWin) {
  $fgHwnd = [SigmaScreenMetrics]::GetForegroundWindow()
  if ($fgHwnd -ne [IntPtr]::Zero) {
    try {
      $targetWin = [System.Windows.Automation.AutomationElement]::FromHandle($fgHwnd)
      $all = $targetWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    } catch {}
  }
}

if (-not $targetWin) {
  [PSCustomObject]@{ ok = $false; error = 'No active window found'; elements = @() } | ConvertTo-Json -Compress
  exit 0
}

$winTitle = (([string]$targetWin.Current.Name) -replace '[\x00-\x1f]', ' ').Trim()
$winPid = [int]$targetWin.Current.ProcessId
$winHwnd = [IntPtr]$targetWin.Current.NativeWindowHandle
$winDpi = $sysDpi
if ($winHwnd -ne [IntPtr]::Zero) {
  try {
    $wd = [int][SigmaScreenMetrics]::GetDpiForWindow($winHwnd)
    if ($wd -gt 0) { $winDpi = $wd }
  } catch {}
}
$dpiScale = [Math]::Round($winDpi / 96.0, 2)
$procName = ''
try { $procName = (Get-Process -Id $winPid -ErrorAction SilentlyContinue).ProcessName } catch {}
$wrc = $targetWin.Current.BoundingRectangle
$winBounds = if ($wrc -and -not $wrc.IsEmpty) {
  @{
    left   = [int]$wrc.Left
    top    = [int]$wrc.Top
    right  = [int]$wrc.Right
    bottom = [int]$wrc.Bottom
    width  = [int]$wrc.Width
    height = [int]$wrc.Height
  }
} else {
  @{ left = 0; top = 0; right = $screenW; bottom = $screenH; width = $screenW; height = $screenH }
}

$elems = New-Object 'System.Collections.Generic.List[object]'
$seen = New-Object 'System.Collections.Generic.HashSet[string]'
$limit = if ($all) { [Math]::Min($all.Count, 1200) } else { 0 }

for ($i = 0; $i -lt $limit; $i++) {
  if ($elems.Count -ge $MaxElements) { break }
  $el = $all.Item($i)
  $ct = $el.Current.ControlType.ProgrammaticName
  if (-not $keepTypes.ContainsKey($ct)) { continue }
  $nm = (([string]$el.Current.Name) -replace '[\x00-\x1f\u200e\u200f]', ' ').Trim()
  if (-not $nm -and $ct -ne 'ControlType.Edit') { continue }
  if ($nm.Length -gt 120) { $nm = $nm.Substring(0, 120) }

  $rc = $el.Current.BoundingRectangle
  if (-not $rc -or $rc.IsEmpty -or [double]::IsInfinity($rc.Left) -or [double]::IsNaN($rc.Left)) { continue }
  if ($rc.Width -lt 12 -or $rc.Height -lt 12) { continue }

  $cx = [int][Math]::Round($rc.Left + ($rc.Width / 2.0))
  $cy = [int][Math]::Round($rc.Top + ($rc.Height / 2.0))
  if ($cx -lt $virtLeft -or $cy -lt $virtTop -or $cx -gt ($virtLeft + $virtW) -or $cy -gt ($virtTop + $virtH)) { continue }

  $shortType = $ct.Replace('ControlType.', '')
  $autoId = (([string]$el.Current.AutomationId) -replace '[\x00-\x1f]', ' ').Trim()
  $hasFocus = [bool]$el.Current.HasKeyboardFocus
  $isFocusable = [bool]$el.Current.IsKeyboardFocusable
  $valText = ''
  if ($shortType -eq 'Edit' -and $hasFocus) {
    try {
      $vp = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and $vp) {
        $valText = ([string]$vp.Current.Value).Trim()
        if ($valText.Length -gt 80) { $valText = $valText.Substring(0, 80) }
      }
    } catch {}
  }

  $dedupKey = "$shortType|$nm|$autoId|$cx|$cy"
  if (-not $seen.Add($dedupKey)) { continue }

  $elems.Add([PSCustomObject]@{
    name        = $nm
    type        = $shortType
    automationId = $autoId
    hasFocus    = $hasFocus
    isFocusable = $isFocusable
    value       = $valText
    x           = $cx
    y           = $cy
    xPct        = [Math]::Round((($cx - $virtLeft) * 100.0) / $virtW, 1)
    yPct        = [Math]::Round((($cy - $virtTop) * 100.0) / $virtH, 1)
    w           = [int]$rc.Width
    h           = [int]$rc.Height
  })
}

[PSCustomObject]@{
  ok          = $true
  windowTitle = $winTitle
  procName    = $procName
  screenW     = $screenW
  screenH     = $screenH
  virtLeft    = $virtLeft
  virtTop     = $virtTop
  virtW       = $virtW
  virtH       = $virtH
  dpiScale    = $dpiScale
  dpiPct      = [int][Math]::Round($dpiScale * 100)
  winBounds   = $winBounds
  elements    = $elems.ToArray()
} | ConvertTo-Json -Compress -Depth 4
