param(
  [switch]$ActivateOnStart
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\SigmaTrayIconMutex', [ref]$createdNew)
if (-not $createdNew) {
  if ($ActivateOnStart) {
    $overlayScript = Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) 'scripts\sigma-overlay.ps1'
    if (Test-Path $overlayScript) {
      $procs = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sigma-overlay.ps1*' }
      $hasLive = $false
      foreach ($pr in $procs) {
        $gp = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue
        if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) { $hasLive = $true } else { Stop-Process -Id $pr.ProcessId -Force -ErrorAction SilentlyContinue }
      }
      if ($hasLive) {
        try { Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4242/api/overlay/activate' -TimeoutSec 2 | Out-Null } catch {}
      } else {
        $psi = New-Object System.Diagnostics.ProcessStartInfo('powershell.exe', "-STA -NoProfile -ExecutionPolicy Bypass -File `"$overlayScript`"")
        $psi.CreateNoWindow = $true
        $psi.UseShellExecute = $false
        [void][System.Diagnostics.Process]::Start($psi)
      }
    }
  }
  exit 0
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir
$iconPath = Join-Path $rootDir 'assets\sigma.ico'
$port = 4242

function Test-SigmaServer {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $async = $client.BeginConnect('127.0.0.1', $port, $null, $null)
    $ok = $async.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($async)
      $client.Close()
      return $true
    }
    $client.Close()
  } catch {}
  return $false
}

function Start-SigmaServer {
  if (-not (Test-SigmaServer)) {
    Start-Process -FilePath 'node' -ArgumentList '--optimize-for-size', '--max-old-space-size=64', 'server.js' -WorkingDirectory $rootDir -WindowStyle Hidden
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Milliseconds 150
      if (Test-SigmaServer) { break }
    }
  }
}

function Stop-SigmaServer {
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
}

function Open-SigmaOrb {
  Start-SigmaServer
  $overlayScript = Join-Path $rootDir 'scripts\sigma-overlay.ps1'
  if (Test-Path $overlayScript) {
    $procs = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*sigma-overlay.ps1*' }
    $hasLive = $false
    foreach ($pr in $procs) {
      $gp = Get-Process -Id $pr.ProcessId -ErrorAction SilentlyContinue
      if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) { $hasLive = $true } else { Stop-Process -Id $pr.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    if ($hasLive) {
      try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/overlay/activate" -TimeoutSec 2 | Out-Null } catch {}
    } else {
      $psi = New-Object System.Diagnostics.ProcessStartInfo('powershell.exe', "-STA -NoProfile -ExecutionPolicy Bypass -File `"$overlayScript`"")
      $psi.CreateNoWindow = $true
      $psi.UseShellExecute = $false
      [void][System.Diagnostics.Process]::Start($psi)
    }
    return
  }
  $url = "http://127.0.0.1:$port/"
  $chrome = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
  $edge = @('C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', 'C:\Program Files\Microsoft\Edge\Application\msedge.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
  $browser = if ($chrome) { $chrome } elseif ($edge) { $edge } else { $null }
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=$url", '--window-size=360,480'
  } else {
    Start-Process $url
  }
}

function Open-SigmaTerminal {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', 'node --optimize-for-size --max-old-space-size=64 cli.js' -WorkingDirectory $rootDir
}

[System.Windows.Forms.Application]::EnableVisualStyles()

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
if (Test-Path $iconPath) {
  $notifyIcon.Icon = New-Object System.Drawing.Icon($iconPath)
} else {
  $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}
$notifyIcon.Text = 'Sigma AI (Click for Orb)'
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$orbItem = New-Object System.Windows.Forms.ToolStripMenuItem('Activate Floating Overlay')
$orbItem.Font = New-Object System.Drawing.Font($orbItem.Font, [System.Drawing.FontStyle]::Bold)
$orbItem.Add_Click({ Open-SigmaOrb })

$cliItem = New-Object System.Windows.Forms.ToolStripMenuItem('Open Sigma Command Prompt')
$cliItem.Add_Click({ Open-SigmaTerminal })

$briefItem = New-Object System.Windows.Forms.ToolStripMenuItem('Run Quick Briefing')
$briefItem.Add_Click({
  try {
    Start-SigmaServer
    $res = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/command" -ContentType 'application/json' -Body '{"input":"briefing"}' -TimeoutSec 10
    $notifyIcon.BalloonTipTitle = 'Sigma Briefing'
    $msg = if ($res.reply.Length -gt 220) { $res.reply.Substring(0, 217) + '...' } else { $res.reply }
    $notifyIcon.BalloonTipText = $msg
    $notifyIcon.ShowBalloonTip(5000)
  } catch {
    $notifyIcon.BalloonTipTitle = 'Sigma'
    $notifyIcon.BalloonTipText = "Could not run briefing: $($_.Exception.Message)"
    $notifyIcon.ShowBalloonTip(4000)
  }
})

$stopServerItem = New-Object System.Windows.Forms.ToolStripMenuItem('Stop Sigma Server')
$stopServerItem.Add_Click({
  Stop-SigmaServer
  $notifyIcon.BalloonTipTitle = 'Sigma'
  $notifyIcon.BalloonTipText = 'Sigma server stopped.'
  $notifyIcon.ShowBalloonTip(2500)
})

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem('Exit Sigma Tray')
$exitItem.Add_Click({
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$menu.Items.AddRange(@(
  $orbItem,
  $cliItem,
  $briefItem,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $stopServerItem,
  (New-Object System.Windows.Forms.ToolStripSeparator),
  $exitItem
))

$notifyIcon.ContextMenuStrip = $menu

$notifyIcon.Add_MouseClick({
  param($sender, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Open-SigmaOrb
  }
})

Start-SigmaServer
if ($ActivateOnStart) {
  Open-SigmaOrb
} else {
  $notifyIcon.BalloonTipTitle = 'Sigma Online'
  $notifyIcon.BalloonTipText = 'Click the Sigma tray icon anytime to activate the bottom-right Orb.'
  $notifyIcon.ShowBalloonTip(3000)
}

[System.Windows.Forms.Application]::Run()
$mutex.ReleaseMutex()
$mutex.Dispose()
