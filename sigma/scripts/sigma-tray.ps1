param(
  [switch]$ActivateOnStart
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\SigmaTrayIconMutex', [ref]$createdNew)
if (-not $createdNew) {
  if ($ActivateOnStart) {
    $scriptDir2 = Split-Path -Parent $MyInvocation.MyCommand.Path
    $rootDir2 = Split-Path -Parent $scriptDir2
    $orbProfile2 = Join-Path $rootDir2 'data\orb-profile'
    $brought = $false
    try {
      $r = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4242/api/orb/front' -ContentType 'application/json' -Body '{"activate":true,"topmost":true,"ensureOpen":true}' -TimeoutSec 3
      if ($r.ok) { $brought = $true }
    } catch {}
    if (-not $brought) {
      New-Item -ItemType Directory -Path (Join-Path $orbProfile2 'Default') -Force | Out-Null
      $chrome = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
      $edge = @('C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', 'C:\Program Files\Microsoft\Edge\Application\msedge.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
      $browser = if ($chrome) { $chrome } elseif ($edge) { $edge } else { $null }
      if ($browser) {
        Start-Process -FilePath $browser -ArgumentList "--user-data-dir=$orbProfile2", '--app=http://127.0.0.1:4242/?bridge=1', '--window-position=-3200,-3200', '--window-size=160,160', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--no-first-run', '--no-default-browser-check', '--class=SigmaOrb'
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
    Start-Process -FilePath 'node' -ArgumentList '--optimize-for-size', '--max-old-space-size=128', 'server.js' -WorkingDirectory $rootDir -WindowStyle Hidden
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
  try {
    $res = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/orb/front" -ContentType 'application/json' -Body '{"activate":true,"topmost":true,"ensureOpen":true}' -TimeoutSec 4
    if ($res.ok) { return }
  } catch {}
  $orbProfile = Join-Path $rootDir 'data\orb-profile'
  New-Item -ItemType Directory -Path (Join-Path $orbProfile 'Default') -Force | Out-Null
  $url = "http://127.0.0.1:$port/"
  $chrome = @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
  $edge = @('C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', 'C:\Program Files\Microsoft\Edge\Application\msedge.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
  $browser = if ($chrome) { $chrome } elseif ($edge) { $edge } else { $null }
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--user-data-dir=$orbProfile", "--app=${url}?bridge=1", '--window-position=-3200,-3200', '--window-size=160,160', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--no-first-run', '--no-default-browser-check', '--class=SigmaOrb'
  }
}

function Open-SigmaTerminal {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/k', 'node --optimize-for-size --max-old-space-size=128 cli.js' -WorkingDirectory $rootDir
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

$orbItem = New-Object System.Windows.Forms.ToolStripMenuItem('Activate Bottom-Right Orb')
$orbItem.Font = New-Object System.Drawing.Font($orbItem.Font, [System.Drawing.FontStyle]::Bold)
$orbItem.Add_Click({ Open-SigmaOrb })

$cliItem = New-Object System.Windows.Forms.ToolStripMenuItem('Open Sigma Command Prompt')
$cliItem.Add_Click({ Open-SigmaTerminal })

$settingsItem = New-Object System.Windows.Forms.ToolStripMenuItem('Notification & Gmail Settings')
$settingsItem.Add_Click({
  Start-SigmaServer
  Start-Process "http://127.0.0.1:$port/settings"
})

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
  $settingsItem,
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
  $notifyIcon.BalloonTipText = 'Click the Sigma tray icon or press Ctrl+Space anytime to wake Sigma Orb.'
  $notifyIcon.ShowBalloonTip(3000)
}

# Register global Ctrl+Space hotkey (Jiwa-style quick wake from anywhere)
$hotkeyCode = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class SigmaHotkeyWindow : NativeWindow {
  public event Action HotkeyPressed;
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  public SigmaHotkeyWindow() { CreateHandle(new CreateParams()); }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312 && m.WParam.ToInt32() == 9001 && HotkeyPressed != null) { HotkeyPressed(); }
    base.WndProc(ref m);
  }
}
'@
try {
  Add-Type -TypeDefinition $hotkeyCode -ReferencedAssemblies System.Windows.Forms -ErrorAction Stop
  $hkWin = New-Object SigmaHotkeyWindow
  [void][SigmaHotkeyWindow]::RegisterHotKey($hkWin.Handle, 9001, 0x0002, 0x20) # Ctrl + Space
  $hkWin.add_HotkeyPressed({
    Open-SigmaOrb
    try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/overlay/activate" -TimeoutSec 2 | Out-Null } catch {}
  })
} catch {}

[System.Windows.Forms.Application]::Run()
try { if ($hkWin) { [void][SigmaHotkeyWindow]::UnregisterHotKey($hkWin.Handle, 9001); $hkWin.DestroyHandle() } } catch {}
$mutex.ReleaseMutex()
$mutex.Dispose()
