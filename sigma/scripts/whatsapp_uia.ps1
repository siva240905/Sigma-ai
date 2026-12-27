param(
  [string]$Mode = 'read_state',
  [string]$TargetHint = ''
)

$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$waRootPids = @(Get-Process | Where-Object { $_.ProcessName -match '^WhatsApp' } | ForEach-Object { [int]$_.Id })
$wvPids = @(
  Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" |
    Where-Object { $waRootPids -contains [int]$_.ParentProcessId } |
    ForEach-Object { [int]$_.ProcessId }
)
$allWaPids = @($waRootPids + $wvPids | Select-Object -Unique)

$root = [System.Windows.Automation.AutomationElement]::RootElement
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)

$cBtn = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$cTxt = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
$cHdr = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Header)
$cTit = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TitleBar)
$cStb = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::StatusBar)
$elemCond = New-Object System.Windows.Automation.OrCondition(,[System.Windows.Automation.Condition[]]@($cBtn, $cTxt, $cHdr, $cTit, $cStb))

$seenTexts = New-Object 'System.Collections.Generic.HashSet[string]'
$textsList = New-Object 'System.Collections.Generic.List[string]'
$buttonsList = New-Object 'System.Collections.Generic.List[object]'
$callWinBounds = $null
$foundWins = 0
$safeHint = ($TargetHint -replace '[^a-zA-Z0-9 _-]', '').Trim()

foreach ($w in $wins) {
  $wn = (([string]$w.Current.Name) -replace '[\x00-\x1f]', ' ').Trim()
  $wp = [int]$w.Current.ProcessId
  $matchTitle = ($wn -match 'WhatsApp|Voice call|Video call')
  if ($safeHint -and $wn -match [regex]::Escape($safeHint)) { $matchTitle = $true }
  if (-not $matchTitle -and ($allWaPids -notcontains $wp)) { continue }

  $foundWins++
  $wrc = $w.Current.BoundingRectangle
  $validWrc = $false
  $wLeft = 0; $wTop = 0; $wRight = 0; $wBottom = 0
  if ($wrc -and -not $wrc.IsEmpty -and -not [double]::IsInfinity($wrc.Left) -and -not [double]::IsNaN($wrc.Left)) {
    $wLeft = [int]$wrc.Left; $wTop = [int]$wrc.Top; $wRight = [int]$wrc.Right; $wBottom = [int]$wrc.Bottom
    $validWrc = $true
    if ($wn -match 'call' -or (($wRight - $wLeft) -lt 950 -and ($wBottom - $wTop) -gt 220 -and ($foundWins -gt 1 -or $wn -match 'WhatsApp'))) {
      $callWinBounds = @($wLeft, $wTop, $wRight, $wBottom)
    }
  }

  $all = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $elemCond)
  if (-not $all) { continue }
  $lim = [Math]::Min($all.Count, 400)
  for ($i = 0; $i -lt $lim; $i++) {
    $el = $all.Item($i)
    $nm = (([string]$el.Current.Name) -replace '[\x00-\x1f]', ' ').Trim()
    if (-not $nm) { continue }
    $ct = $el.Current.ControlType.ProgrammaticName
    if ($ct -eq 'ControlType.Button') {
      $rc = $el.Current.BoundingRectangle
      if ($rc -and -not $rc.IsEmpty -and -not [double]::IsInfinity($rc.Left) -and -not [double]::IsNaN($rc.Left) -and $rc.Width -gt 8 -and $rc.Height -gt 8) {
        $buttonsList.Add([PSCustomObject]@{
          name   = $nm
          x      = [int]($rc.Left + $rc.Width / 2)
          y      = [int]($rc.Top + $rc.Height / 2)
          left   = [int]$rc.Left
          top    = [int]$rc.Top
          right  = [int]$rc.Right
          bottom = [int]$rc.Bottom
        })
      }
    } else {
      if ($nm.Length -le 90 -and $seenTexts.Add($nm) -and $textsList.Count -lt 60) {
        $textsList.Add($nm)
      }
    }
  }
}

[PSCustomObject]@{
  mode          = $Mode
  windowCount   = $foundWins
  callWinBounds = $callWinBounds
  texts         = $textsList.ToArray()
  buttons       = $buttonsList.ToArray()
} | ConvertTo-Json -Compress -Depth 4
