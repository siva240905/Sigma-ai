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
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
'@

$screenW = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(0))
$screenH = [Math]::Max(1, [SigmaScreenMetrics]::GetSystemMetrics(1))

$root = [System.Windows.Automation.AutomationElement]::RootElement
$targetWin = $null
$hint = ($AppHint -replace '[^\w .-]', '').Trim()

if ($hint) {
  $hintLower = $hint.ToLowerInvariant()
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $fgHwnd = [SigmaScreenMetrics]::GetForegroundWindow()
  foreach ($w in $wins) {
    if ($w.Current.IsOffscreen) { continue }
    $wn = ([string]$w.Current.Name).Trim()
    $wp = [int]$w.Current.ProcessId
    $pname = ''
    try { $pname = (Get-Process -Id $wp -ErrorAction SilentlyContinue).ProcessName.ToLowerInvariant() } catch {}
    if (($pname -and $pname -like "*$hintLower*") -or ($wn -and $wn.ToLowerInvariant() -like "*$hintLower*")) {
      $rc = $w.Current.BoundingRectangle
      if ($rc -and -not $rc.IsEmpty -and $rc.Width -ge 160 -and $rc.Height -ge 120) {
        $targetWin = $w
        if ([IntPtr]$w.Current.NativeWindowHandle -eq $fgHwnd) { break }
      }
    }
  }
}

if (-not $targetWin) {
  $fgHwnd = [SigmaScreenMetrics]::GetForegroundWindow()
  if ($fgHwnd -ne [IntPtr]::Zero) {
    try { $targetWin = [System.Windows.Automation.AutomationElement]::FromHandle($fgHwnd) } catch {}
  }
}

if (-not $targetWin) {
  [PSCustomObject]@{ ok = $false; error = 'No active window found'; elements = @() } | ConvertTo-Json -Compress
  exit 0
}

$winTitle = (([string]$targetWin.Current.Name) -replace '[\x00-\x1f]', ' ').Trim()
$winPid = [int]$targetWin.Current.ProcessId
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

$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$all = $targetWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)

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

  $cx = [int]($rc.Left + ($rc.Width / 2.0))
  $cy = [int]($rc.Top + ($rc.Height / 2.0))
  if ($cx -lt 0 -or $cy -lt 0 -or $cx -gt $screenW -or $cy -gt $screenH) { continue }

  $shortType = $ct.Replace('ControlType.', '')
  $dedupKey = "$shortType|$nm|$cx|$cy"
  if (-not $seen.Add($dedupKey)) { continue }

  $elems.Add([PSCustomObject]@{
    name = $nm
    type = $shortType
    x    = $cx
    y    = $cy
    xPct = [Math]::Round(($cx * 100.0) / $screenW, 1)
    yPct = [Math]::Round(($cy * 100.0) / $screenH, 1)
    w    = [int]$rc.Width
    h    = [int]$rc.Height
  })
}

[PSCustomObject]@{
  ok          = $true
  windowTitle = $winTitle
  procName    = $procName
  screenW     = $screenW
  screenH     = $screenH
  winBounds   = $winBounds
  elements    = $elems.ToArray()
} | ConvertTo-Json -Compress -Depth 4
