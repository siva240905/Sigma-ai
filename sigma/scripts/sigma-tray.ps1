param(
  [switch]$ActivateOnStart
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\SigmaTrayIconMutex', [ref]$createdNew)
if (-not $createdNew) {
  if ($ActivateOnStart) {
    try {
      Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4242/api/overlay/activate' -ContentType 'application/json' -Body '{"source":"tray"}' -TimeoutSec 3 | Out-Null
    } catch {}
  }
  exit 0
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $scriptDir
$dataDir = Join-Path $rootDir 'data'
$manualStopFlag = Join-Path $dataDir 'manual-stop.flag'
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
  param([switch]$ClearStopFlag)
  if ($ClearStopFlag -and (Test-Path $manualStopFlag)) {
    Remove-Item $manualStopFlag -Force -ErrorAction SilentlyContinue
  }
  if (-not (Test-SigmaServer)) {
    Start-Process -FilePath 'node' -ArgumentList '--optimize-for-size', '--max-old-space-size=96', 'server.js' -WorkingDirectory $rootDir -WindowStyle Hidden
    for ($i = 0; $i -lt 25; $i++) {
      Start-Sleep -Milliseconds 150
      if (Test-SigmaServer) { break }
    }
  }
}

function Stop-SigmaServer {
  if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
  Set-Content -Path $manualStopFlag -Value ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -Encoding ASCII
  try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/shutdown" -TimeoutSec 2 | Out-Null } catch {}
  Start-Sleep -Milliseconds 300
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
}

function Open-SigmaOrb {
  Start-SigmaServer -ClearStopFlag
  try {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/overlay/activate" -ContentType 'application/json' -Body '{"source":"tray"}' -TimeoutSec 5 | Out-Null
  } catch {}
}

function Open-SigmaTerminal {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', 'node --optimize-for-size --max-old-space-size=96 cli.js' -WorkingDirectory $rootDir
}

[System.Windows.Forms.Application]::EnableVisualStyles()

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
if (Test-Path $iconPath) {
  $notifyIcon.Icon = New-Object System.Drawing.Icon($iconPath)
} else {
  $notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}
$notifyIcon.Text = 'Sigma AI (Background)'
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$orbItem = New-Object System.Windows.Forms.ToolStripMenuItem('Activate Sigma Pill')
$orbItem.Font = New-Object System.Drawing.Font($orbItem.Font, [System.Drawing.FontStyle]::Bold)
$orbItem.Add_Click({ Open-SigmaOrb })

$settingsItem = New-Object System.Windows.Forms.ToolStripMenuItem('Settings (Telegram / Notify / Gmail)')
$settingsItem.Add_Click({
  Start-SigmaServer -ClearStopFlag
  Start-Process "http://127.0.0.1:$port/settings"
})

$restartServerItem = New-Object System.Windows.Forms.ToolStripMenuItem('Start / Restart Sigma Server')
$restartServerItem.Add_Click({
  if (Test-Path $manualStopFlag) { Remove-Item $manualStopFlag -Force -ErrorAction SilentlyContinue }
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 300
  Start-SigmaServer -ClearStopFlag
  $notifyIcon.Text = 'Sigma AI (Running)'
  $notifyIcon.BalloonTipTitle = 'Sigma'
  $notifyIcon.BalloonTipText = 'Sigma background server started.'
  $notifyIcon.ShowBalloonTip(2500)
})

$cliItem = New-Object System.Windows.Forms.ToolStripMenuItem('Open Sigma Command Prompt')
$cliItem.Add_Click({ Open-SigmaTerminal })

$stopServerItem = New-Object System.Windows.Forms.ToolStripMenuItem('Stop Sigma Server')
$stopServerItem.Add_Click({
  Stop-SigmaServer
  $notifyIcon.Text = 'Sigma AI (Stopped)'
  $notifyIcon.BalloonTipTitle = 'Sigma'
  $notifyIcon.BalloonTipText = 'Sigma server stopped (auto-restart paused).'
  $notifyIcon.ShowBalloonTip(2500)
})

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem('Exit Sigma Tray')
$exitItem.Add_Click({
  Stop-SigmaServer
  if ($watchdog) { $watchdog.Stop(); $watchdog.Dispose() }
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

$menu.Items.AddRange(@(
  $orbItem,
  $settingsItem,
  $restartServerItem,
  $cliItem,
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

# Headless boot: start Node server + Telegram bot in background without opening Browser/HUD
Start-SigmaServer -ClearStopFlag
if ($ActivateOnStart) {
  Open-SigmaOrb
} else {
  $notifyIcon.Text = 'Sigma AI (Running)'
}

# 5-second crash-recovery watchdog (restarts only if manual-stop.flag is absent)
$watchdog = New-Object System.Windows.Forms.Timer
$watchdog.Interval = 5000
$watchdog.Add_Tick({
  if (Test-Path $manualStopFlag) {
    $notifyIcon.Text = 'Sigma AI (Stopped)'
    return
  }
  if (-not (Test-SigmaServer)) {
    Start-SigmaServer
    if (Test-SigmaServer) {
      $notifyIcon.Text = 'Sigma AI (Running)'
      $notifyIcon.BalloonTipTitle = 'Sigma Watchdog'
      $notifyIcon.BalloonTipText = 'Sigma server crashed and auto-restarted cleanly.'
      $notifyIcon.ShowBalloonTip(3000)
    }
  } else {
    $notifyIcon.Text = 'Sigma AI (Running)'
  }
})
$watchdog.Start()

[System.Windows.Forms.Application]::Run()
try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
