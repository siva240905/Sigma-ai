param(
  [int]$Port = 4242,
  [switch]$SmokeTest
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.Speech

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\SigmaOverlayMutex', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

if (-not ('SigmaNative.OverlayWin32' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace SigmaNative {
  public static class OverlayWin32 {
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetConsoleWindow();

    [DllImport("winmm.dll", EntryPoint = "mciSendStringW", CharSet = CharSet.Unicode)]
    public static extern int MciSendString(string command, StringBuilder buffer, int bufferSize, IntPtr hwndCallback);
  }
}
'@
}

# Hide only the PowerShell console window (never the WPF overlay window)
try {
  $conHwnd = [SigmaNative.OverlayWin32]::GetConsoleWindow()
  if ($conHwnd -ne [IntPtr]::Zero) { [void][SigmaNative.OverlayWin32]::ShowWindow($conHwnd, 0) }
} catch {}

$baseUrl = "http://127.0.0.1:$Port"

[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="SIGMA // Floating AI"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ResizeMode="NoResize"
        ShowInTaskbar="True"
        Width="372"
        SizeToContent="Height">
  <Window.Resources>
    <Style TargetType="Button" x:Key="IconBtn">
      <Setter Property="Background" Value="#171717"/>
      <Setter Property="Foreground" Value="#F5F5F5"/>
      <Setter Property="BorderBrush" Value="#2D2D2D"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="FontFamily" Value="Segoe UI"/>
      <Setter Property="FontSize" Value="11"/>
      <Setter Property="Padding" Value="7,3"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="7" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="Button" x:Key="SilverBtn">
      <Setter Property="Background" Value="#F5F5F5"/>
      <Setter Property="Foreground" Value="#0B0B0B"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="FontSize" Value="11"/>
      <Setter Property="Padding" Value="10,6"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border Background="{TemplateBinding Background}" CornerRadius="8" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Grid Margin="6">
    <!-- Expanded / Compact Main HUD -->
    <Border x:Name="MainCard" Background="#0B0B0B" BorderBrush="#2E2E2E" BorderThickness="1.2" CornerRadius="14" Padding="12">
      <Border.Effect>
        <DropShadowEffect Color="#000000" BlurRadius="16" ShadowDepth="2" Opacity="0.72"/>
      </Border.Effect>
      <StackPanel>
        <!-- Drag Header -->
        <Grid x:Name="DragHeader" Background="Transparent" Cursor="SizeAll" Margin="0,0,0,8">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="Auto"/>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
            <Ellipse x:Name="StatusDot" Width="9" Height="9" Fill="#F5F5F5" Margin="0,0,8,0"/>
            <TextBlock Text="SIGMA" Foreground="#F5F5F5" FontFamily="Consolas" FontWeight="Bold" FontSize="13"/>
            <Border Background="#181818" BorderBrush="#2F2F2F" BorderThickness="1" CornerRadius="8" Padding="7,2" Margin="8,0,0,0">
              <TextBlock x:Name="StatusText" Text="Idle" Foreground="#D4D4D4" FontSize="10.5" FontFamily="Segoe UI"/>
            </Border>
          </StackPanel>
          <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
            <Button x:Name="BtnExpand" Content="Expand" Style="{StaticResource IconBtn}" Margin="0,0,4,0" ToolTip="Toggle Compact / Expanded details"/>
            <Button x:Name="BtnMinimize" Content="&#x2014;" Style="{StaticResource IconBtn}" Width="26" Margin="0,0,4,0" ToolTip="Collapse to floating pill"/>
            <Button x:Name="BtnClose" Content="&#x2715;" Style="{StaticResource IconBtn}" Width="26" ToolTip="Close overlay"/>
          </StackPanel>
        </Grid>

        <!-- Conversation Session Bar -->
        <Grid Margin="0,0,0,7">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <ComboBox x:Name="ChatPicker" Background="#151515" Foreground="#E5E5E5" BorderBrush="#2A2A2A" BorderThickness="1" FontSize="11" Height="25" Padding="6,2" ToolTip="Switch / Reopen saved conversation"/>
          <Button x:Name="BtnNewChat" Grid.Column="1" Content="New Chat" Style="{StaticResource IconBtn}" Margin="6,0,0,0" ToolTip="Start isolated new conversation"/>
        </Grid>

        <!-- Task Monitor Strip -->
        <Border Background="#121212" BorderBrush="#242424" BorderThickness="1" CornerRadius="9" Padding="9,7" Margin="0,0,0,8">
          <StackPanel>
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="Auto"/>
              </Grid.ColumnDefinitions>
              <TextBlock x:Name="TaskActionText" Text="Ready on top of all windows" Foreground="#E5E5E5" FontSize="11.5" TextTrimming="CharacterEllipsis"/>
              <TextBlock x:Name="VerifyBadge" Grid.Column="1" Text="" Foreground="#A3A3A3" FontSize="10" FontFamily="Consolas" Margin="8,0,0,0"/>
            </Grid>
            <ProgressBar x:Name="TaskProgress" Height="4" Minimum="0" Maximum="100" Value="0" Background="#1E1E1E" Foreground="#F5F5F5" BorderThickness="0" Margin="0,6,0,0"/>
          </StackPanel>
        </Border>

        <!-- Reply & Screen Awareness Output (Selectable for Code & Multi-Turn Context) -->
        <Border x:Name="ReplyPanel" Background="#121212" BorderBrush="#242424" BorderThickness="1" CornerRadius="9" Padding="8" Margin="0,0,0,8" MaxHeight="165">
          <TextBox x:Name="ReplyText" Text="SIGMA online. Type or speak a command, or click See Screen." IsReadOnly="True" Background="Transparent" Foreground="#F5F5F5" BorderThickness="0" FontSize="11.5" FontFamily="Segoe UI" TextWrapping="Wrap" VerticalScrollBarVisibility="Auto" AcceptsReturn="True"/>
        </Border>

        <!-- Extra Details Section (Expanded Only) -->
        <Border x:Name="ExpandedPanel" Visibility="Collapsed" Background="#101010" BorderBrush="#242424" BorderThickness="1" CornerRadius="9" Padding="9" Margin="0,0,0,8">
          <StackPanel>
            <TextBlock Text="RECENT TASKS &amp; SCREEN CONTEXT" Foreground="#8A8A8A" FontFamily="Consolas" FontSize="10" Margin="0,0,0,4"/>
            <TextBlock x:Name="ExpandedMetaText" Text="No recent tasks yet." Foreground="#D4D4D4" FontSize="11" TextWrapping="Wrap"/>
          </StackPanel>
        </Border>

        <!-- Permission / Confirmation Gate -->
        <Border x:Name="ConfirmBar" Visibility="Collapsed" Background="#1A1610" BorderBrush="#F59E0B" BorderThickness="1" CornerRadius="9" Padding="9" Margin="0,0,0,8">
          <StackPanel>
            <TextBlock x:Name="ConfirmPromptText" Text="Permission required" Foreground="#F5F5F5" FontSize="11.5" TextWrapping="Wrap" Margin="0,0,0,7"/>
            <StackPanel Orientation="Horizontal" HorizontalAlignment="Right">
              <Button x:Name="BtnConfirmCancel" Content="Cancel" Style="{StaticResource IconBtn}" Margin="0,0,6,0"/>
              <Button x:Name="BtnConfirmAlways" Content="Always Allow" Style="{StaticResource IconBtn}" Margin="0,0,6,0" Visibility="Collapsed"/>
              <Button x:Name="BtnConfirmAllow" Content="Allow" Style="{StaticResource SilverBtn}"/>
            </StackPanel>
          </StackPanel>
        </Border>

        <!-- Quick Controls -->
        <StackPanel Orientation="Horizontal" Margin="0,0,0,8">
          <Button x:Name="BtnVoice" Content="Voice" Style="{StaticResource IconBtn}" Margin="0,0,6,0" ToolTip="Speak voice command"/>
          <Button x:Name="BtnScreen" Content="See Screen" Style="{StaticResource IconBtn}" Margin="0,0,6,0" ToolTip="Observe active screen with OCR + AI Vision"/>
          <Button x:Name="BtnActiveWin" Content="See App" Style="{StaticResource IconBtn}" Margin="0,0,6,0" ToolTip="Inspect active foreground app"/>
          <Button x:Name="BtnStatus" Content="PC Health" Style="{StaticResource IconBtn}" ToolTip="Check CPU, RAM, and battery"/>
        </StackPanel>

        <!-- Text Input -->
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <Border Background="#151515" BorderBrush="#2E2E2E" BorderThickness="1" CornerRadius="8" Padding="8,5">
            <TextBox x:Name="InputBox" Background="Transparent" Foreground="#F5F5F5" CaretBrush="#F5F5F5" BorderThickness="0" FontSize="12" VerticalContentAlignment="Center"/>
          </Border>
          <Button x:Name="BtnSend" Grid.Column="1" Content="Send" Style="{StaticResource SilverBtn}" Margin="6,0,0,0"/>
        </Grid>
      </StackPanel>
    </Border>

    <!-- Minimized Always-On-Top Floating Pill -->
    <Border x:Name="MiniPill" Visibility="Collapsed" Background="#0B0B0B" BorderBrush="#3A3A3A" BorderThickness="1.2" CornerRadius="20" Padding="10,6" HorizontalAlignment="Right" Cursor="SizeAll">
      <Border.Effect>
        <DropShadowEffect Color="#000000" BlurRadius="14" ShadowDepth="2" Opacity="0.72"/>
      </Border.Effect>
      <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
        <Ellipse x:Name="MiniDot" Width="8" Height="8" Fill="#F5F5F5" Margin="0,0,7,0"/>
        <TextBlock x:Name="MiniText" Text="SIGMA • Idle" Foreground="#F5F5F5" FontFamily="Consolas" FontSize="11.5" VerticalAlignment="Center" Margin="0,0,8,0"/>
        <Button x:Name="BtnMiniVoice" Content="Mic" Style="{StaticResource IconBtn}" Padding="6,2" Margin="0,0,4,0"/>
        <Button x:Name="BtnRestore" Content="+" Style="{StaticResource IconBtn}" Width="24" Padding="2,2" ToolTip="Expand Sigma Overlay"/>
      </StackPanel>
    </Border>
  </Grid>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$win = [Windows.Markup.XamlReader]::Load($reader)

$MainCard = $win.FindName('MainCard')
$MiniPill = $win.FindName('MiniPill')
$DragHeader = $win.FindName('DragHeader')
$StatusDot = $win.FindName('StatusDot')
$MiniDot = $win.FindName('MiniDot')
$StatusText = $win.FindName('StatusText')
$MiniText = $win.FindName('MiniText')
$TaskActionText = $win.FindName('TaskActionText')
$VerifyBadge = $win.FindName('VerifyBadge')
$TaskProgress = $win.FindName('TaskProgress')
$ReplyText = $win.FindName('ReplyText')
$ExpandedPanel = $win.FindName('ExpandedPanel')
$ExpandedMetaText = $win.FindName('ExpandedMetaText')
$ConfirmBar = $win.FindName('ConfirmBar')
$ConfirmPromptText = $win.FindName('ConfirmPromptText')
$BtnConfirmCancel = $win.FindName('BtnConfirmCancel')
$BtnConfirmAlways = $win.FindName('BtnConfirmAlways')
$BtnConfirmAllow = $win.FindName('BtnConfirmAllow')
$BtnExpand = $win.FindName('BtnExpand')
$BtnMinimize = $win.FindName('BtnMinimize')
$BtnClose = $win.FindName('BtnClose')
$BtnVoice = $win.FindName('BtnVoice')
$BtnScreen = $win.FindName('BtnScreen')
$BtnActiveWin = $win.FindName('BtnActiveWin')
$BtnStatus = $win.FindName('BtnStatus')
$BtnMiniVoice = $win.FindName('BtnMiniVoice')
$BtnRestore = $win.FindName('BtnRestore')
$ChatPicker = $win.FindName('ChatPicker')
$BtnNewChat = $win.FindName('BtnNewChat')
$InputBox = $win.FindName('InputBox')
$BtnSend = $win.FindName('BtnSend')

$state = [hashtable]::Synchronized(@{
  isMinimized = $false
  isExpanded = $false
  isListening = $false
  ttsEnabled = $true
  hasElevenLabs = $false
  activeConversationId = ''
  suppressPickerEvent = $false
  pendingConfirmId = ''
  pendingConfirmKind = ''
  closingIntent = $false
  sseClient = $null
  sseStream = $null
  recentList = New-Object System.Collections.ArrayList
})

$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(30)

$mediaPlayer = New-Object System.Windows.Media.MediaPlayer
$sapiSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$sapiSynth.Rate = 1

function Get-StatusBrush([string]$statusName) {
  switch ($statusName) {
    'Listening'           { return '#38D9FF' }
    'Thinking'            { return '#F5F5F5' }
    'Working'             { return '#FBBF24' }
    'Observing Screen'    { return '#60A5FA' }
    'Awaiting Permission' { return '#F59E0B' }
    'Task Completed'      { return '#34D399' }
    'Error'               { return '#F87171' }
    default               { return '#D4D4D4' }
  }
}

$conv = New-Object System.Windows.Media.BrushConverter

$iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
$pool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 4, $iss, $Host)
$pool.ApartmentState = 'MTA'
$pool.Open()

function Start-BgJob([scriptblock]$Script, [object[]]$ArgsList = @()) {
  $ps = [powershell]::Create()
  $ps.RunspacePool = $pool
  [void]$ps.AddScript($Script)
  foreach ($a in $ArgsList) { [void]$ps.AddArgument($a) }
  $handle = $ps.BeginInvoke()
  return @{ Ps = $ps; Handle = $handle }
}

function Set-LiveStatus([string]$statusName, [string]$actionText = '') {
  $win.Dispatcher.Invoke([Action]{
    $StatusText.Text = $statusName
    $MiniText.Text = "SIGMA - $statusName"
    $hex = Get-StatusBrush $statusName
    $brush = $conv.ConvertFromString($hex)
    $StatusDot.Fill = $brush
    $MiniDot.Fill = $brush
    if ($actionText) { $TaskActionText.Text = $actionText }
  })
}

function Clamp-ToMonitor {
  try {
    $src = [System.Windows.PresentationSource]::FromVisual($win)
    if (-not $src -or -not $src.CompositionTarget) { return }
    $m = $src.CompositionTarget.TransformToDevice
    $dpiX = [Math]::Max(1.0, $m.M11)
    $dpiY = [Math]::Max(1.0, $m.M22)

    $cx = [int](($win.Left + ($win.ActualWidth / 2)) * $dpiX)
    $cy = [int](($win.Top + ($win.ActualHeight / 2)) * $dpiY)
    $scr = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($cx, $cy)))
    $wa = $scr.WorkingArea

    $minL = $wa.Left / $dpiX
    $minT = $wa.Top / $dpiY
    $maxL = ($wa.Right / $dpiX) - $win.ActualWidth - 8
    $maxT = ($wa.Bottom / $dpiY) - $win.ActualHeight - 8

    $win.Left = [Math]::Max($minL + 4, [Math]::Min($win.Left, $maxL))
    $win.Top = [Math]::Max($minT + 4, [Math]::Min($win.Top, $maxT))
  } catch {}
}

function Assert-TopMost {
  try {
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
    if ($hwnd -ne [IntPtr]::Zero) {
      [void][SigmaNative.OverlayWin32]::ShowWindow($hwnd, 5)
      [void][SigmaNative.OverlayWin32]::SetWindowPos(
        $hwnd,
        [SigmaNative.OverlayWin32]::HWND_TOPMOST,
        0, 0, 0, 0,
        [SigmaNative.OverlayWin32]::SWP_NOMOVE -bor [SigmaNative.OverlayWin32]::SWP_NOSIZE -bor [SigmaNative.OverlayWin32]::SWP_NOACTIVATE -bor [SigmaNative.OverlayWin32]::SWP_SHOWWINDOW
      )
    }
  } catch {}
}

function Play-SigmaVoice([string]$text) {
  if (-not $state.ttsEnabled -or [string]::IsNullOrWhiteSpace($text)) { return }
  $spoken = ($text -replace 'https?://\S+', 'link' -replace '[*_`#]', '').Trim()
  if ($spoken.Length -gt 600) { $spoken = $spoken.Substring(0, 600) }
  if (-not $spoken) { return }

  if ($state.hasElevenLabs) {
    $null = Start-BgJob -Script {
      param($win, $baseUrl, $spoken, $mediaPlayer, $sapiSynth)
      try {
        $c = New-Object System.Net.Http.HttpClient
        $c.Timeout = [TimeSpan]::FromSeconds(15)
        $payload = (@{ text = $spoken } | ConvertTo-Json -Compress)
        $content = New-Object System.Net.Http.StringContent($payload, [System.Text.Encoding]::UTF8, 'application/json')
        $resp = $c.PostAsync("$baseUrl/api/tts", $content).Result
        if ($resp.IsSuccessStatusCode) {
          $bytes = $resp.Content.ReadAsByteArrayAsync().Result
          $tmpMp3 = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "sigma-tts-$([guid]::NewGuid().ToString('N')).mp3")
          [System.IO.File]::WriteAllBytes($tmpMp3, $bytes)
          $win.Dispatcher.Invoke([Action]{
            try {
              $mediaPlayer.Stop()
              $mediaPlayer.Open([Uri]::new($tmpMp3))
              $mediaPlayer.Play()
            } catch {}
          })
          $c.Dispose()
          return
        }
        $c.Dispose()
      } catch {}
      try {
        $sapiSynth.SpeakAsyncCancelAll()
        [void]$sapiSynth.SpeakAsync($spoken)
      } catch {}
    } -ArgsList @($win, $baseUrl, $spoken, $mediaPlayer, $sapiSynth)
  } else {
    try {
      $sapiSynth.SpeakAsyncCancelAll()
      [void]$sapiSynth.SpeakAsync($spoken)
    } catch {}
  }
}

function Show-ConfirmationPrompt([string]$id, [string]$kind, [string]$prompt) {
  $win.Dispatcher.Invoke([Action]{
    $state.pendingConfirmId = $id
    $state.pendingConfirmKind = $kind
    $ConfirmPromptText.Text = $prompt
    $BtnConfirmAlways.Visibility = if ($kind -eq 'screen_permission') { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
    $ConfirmBar.Visibility = [System.Windows.Visibility]::Visible
    if ($state.isMinimized) {
      $state.isMinimized = $false
      $MiniPill.Visibility = [System.Windows.Visibility]::Collapsed
      $MainCard.Visibility = [System.Windows.Visibility]::Visible
      $win.Width = 372
      Clamp-ToMonitor
    }
  })
}

function Sync-ConversationsUi($convs, $msgs, $activeConv) {
  $win.Dispatcher.Invoke([Action]{
    $state.suppressPickerEvent = $true
    try {
      $ChatPicker.Items.Clear()
      $selIdx = 0
      $i = 0
      foreach ($cv in $convs) {
        $item = New-Object System.Windows.Controls.ComboBoxItem
        $item.Content = "$($cv.title) ($($cv.messageCount))"
        $item.Tag = [string]$cv.id
        [void]$ChatPicker.Items.Add($item)
        if ($activeConv -and $cv.id -eq $activeConv.id) { $selIdx = $i }
        $i++
      }
      if ($ChatPicker.Items.Count -gt 0) { $ChatPicker.SelectedIndex = $selIdx }
      if ($activeConv) { $state.activeConversationId = [string]$activeConv.id }
      if ($msgs -and $msgs.Count -gt 0) {
        $lines = @()
        foreach ($m in ($msgs | Select-Object -Last 8)) {
          $who = if ($m.role -eq 'user') { 'You' } else { 'SIGMA' }
          $lines += "[$who] $($m.content)"
        }
        $ReplyText.Text = ($lines -join "`n`n")
        $ReplyText.ScrollToEnd()
      } else {
        $ReplyText.Text = 'New conversation ready. Ask SIGMA anything or start a coding task.'
      }
      if ($activeConv -and $activeConv.projectName) {
        $ExpandedMetaText.Text = "Project: $($activeConv.projectName) [$($activeConv.projectTech)]`nFiles: $(($activeConv.projectFiles -join ', '))"
      }
    } finally {
      $state.suppressPickerEvent = $false
    }
  })
}

function Load-ConversationsFromServer {
  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $ChatPicker, $ReplyText, $ExpandedMetaText)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $data = ($c.GetStringAsync("$baseUrl/api/conversations").Result) | ConvertFrom-Json
      $c.Dispose()
      $win.Dispatcher.Invoke([Action]{
        $state.suppressPickerEvent = $true
        try {
          $ChatPicker.Items.Clear()
          $selIdx = 0; $i = 0
          foreach ($cv in $data.conversations) {
            $item = New-Object System.Windows.Controls.ComboBoxItem
            $item.Content = "$($cv.title) ($($cv.messageCount))"
            $item.Tag = [string]$cv.id
            [void]$ChatPicker.Items.Add($item)
            if ($data.activeConversation -and $cv.id -eq $data.activeConversation.id) { $selIdx = $i }
            $i++
          }
          if ($ChatPicker.Items.Count -gt 0) { $ChatPicker.SelectedIndex = $selIdx }
          if ($data.activeConversation) { $state.activeConversationId = [string]$data.activeConversation.id }
          if ($data.messages -and $data.messages.Count -gt 0) {
            $lines = @()
            foreach ($m in ($data.messages | Select-Object -Last 8)) {
              $who = if ($m.role -eq 'user') { 'You' } else { 'SIGMA' }
              $lines += "[$who] $($m.content)"
            }
            $ReplyText.Text = ($lines -join "`n`n")
            $ReplyText.ScrollToEnd()
          }
          if ($data.activeConversation -and $data.activeConversation.projectName) {
            $ExpandedMetaText.Text = "Project: $($data.activeConversation.projectName) [$($data.activeConversation.projectTech)]`nFiles: $(($data.activeConversation.projectFiles -join ', '))"
          }
        } finally {
          $state.suppressPickerEvent = $false
        }
      })
    } catch {}
  } -ArgsList @($win, $state, $baseUrl, $ChatPicker, $ReplyText, $ExpandedMetaText)
}

function Hide-ConfirmationPrompt {
  $win.Dispatcher.Invoke([Action]{
    $state.pendingConfirmId = ''
    $state.pendingConfirmKind = ''
    $ConfirmBar.Visibility = [System.Windows.Visibility]::Collapsed
  })
}

function Invoke-SigmaCommand([string]$cmdText, [bool]$screenAuth = $false) {
  $trimmed = $cmdText.Trim()
  if (-not $trimmed) { return }
  Set-LiveStatus 'Thinking' "Queued: $trimmed"
  $win.Dispatcher.Invoke([Action]{ $TaskProgress.Value = 18; $VerifyBadge.Text = '' })

  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $trimmed, $screenAuth, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $ConfirmBar, $ConfirmPromptText, $BtnConfirmAlways, $MainCard, $MiniPill, $conv, $mediaPlayer, $sapiSynth)
    function Update-UiStatus($st, $act) {
      $hex = switch ($st) {
        'Listening'           { '#38D9FF' }
        'Thinking'            { '#F5F5F5' }
        'Working'             { '#FBBF24' }
        'Observing Screen'    { '#60A5FA' }
        'Awaiting Permission' { '#F59E0B' }
        'Task Completed'      { '#34D399' }
        'Error'               { '#F87171' }
        default               { '#D4D4D4' }
      }
      $win.Dispatcher.Invoke([Action]{
        $StatusText.Text = $st
        $MiniText.Text = "SIGMA - $st"
        $b = $conv.ConvertFromString($hex)
        $StatusDot.Fill = $b
        $MiniDot.Fill = $b
        if ($act) { $TaskActionText.Text = $act }
      })
    }
    try {
      $c = New-Object System.Net.Http.HttpClient
      $c.Timeout = [TimeSpan]::FromSeconds(45)
      $body = (@{ input = $trimmed; source = 'overlay'; screenAuthorized = $screenAuth; conversationId = $state.activeConversationId } | ConvertTo-Json -Compress)
      $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
      $resp = $c.PostAsync("$baseUrl/api/command", $content).Result
      $raw = $resp.Content.ReadAsStringAsync().Result
      $json = $raw | ConvertFrom-Json
      $c.Dispose()

      if ($null -ne $json.hasElevenLabsVoice) { $state.hasElevenLabs = [bool]$json.hasElevenLabsVoice }

      $win.Dispatcher.Invoke([Action]{
        if ($json.conversationId) { $state.activeConversationId = [string]$json.conversationId }
        if ($json.reply) {
          $prev = if ($ReplyText.Text -and $ReplyText.Text -notlike 'SIGMA online.*' -and $ReplyText.Text -notlike 'New conversation ready.*') { $ReplyText.Text + "`n`n" } else { '' }
          $updated = "$prev[You] $trimmed`n`n[SIGMA] $($json.reply)"
          if ($updated.Length -gt 8000) { $updated = $updated.Substring($updated.Length - 8000) }
          $ReplyText.Text = $updated
          $ReplyText.ScrollToEnd()
        }
        if ($json.action -eq 'awaiting_confirmation' -and $json.pendingConfirmation) {
          $state.pendingConfirmId = [string]$json.pendingConfirmation.id
          $state.pendingConfirmKind = [string]$json.pendingConfirmation.kind
          $ConfirmPromptText.Text = [string]$json.pendingConfirmation.prompt
          $BtnConfirmAlways.Visibility = if ($state.pendingConfirmKind -eq 'screen_permission') { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
          $ConfirmBar.Visibility = [System.Windows.Visibility]::Visible
          if ($state.isMinimized) {
            $state.isMinimized = $false
            $MiniPill.Visibility = [System.Windows.Visibility]::Collapsed
            $MainCard.Visibility = [System.Windows.Visibility]::Visible
            $win.Width = 372
          }
        } else {
          $state.pendingConfirmId = ''
          $state.pendingConfirmKind = ''
          $ConfirmBar.Visibility = [System.Windows.Visibility]::Collapsed
          if ($json.verified -eq $false) {
            $VerifyBadge.Text = 'UNVERIFIED'
            $VerifyBadge.Foreground = $conv.ConvertFromString('#F87171')
            Update-UiStatus 'Error' 'Verification failed'
          } else {
            $VerifyBadge.Text = 'VERIFIED'
            $VerifyBadge.Foreground = $conv.ConvertFromString('#34D399')
            Update-UiStatus 'Task Completed' "Done: $($json.action)"
          }
          $TaskProgress.Value = 100
        }
      })

      if ($state.ttsEnabled -and $json.reply) {
        $voiceText = if ($json.spokenReply) { [string]$json.spokenReply } else { [string]$json.reply }
        $spoken = ($voiceText -replace 'https?://\S+', 'link' -replace '[*_`#]', '').Trim()
        if ($spoken.Length -gt 600) { $spoken = $spoken.Substring(0, 600) }
        $playedEl = $false
        if ($state.hasElevenLabs -and $spoken) {
          try {
            $tc = New-Object System.Net.Http.HttpClient
            $tc.Timeout = [TimeSpan]::FromSeconds(15)
            $tp = (@{ text = $spoken } | ConvertTo-Json -Compress)
            $tcon = New-Object System.Net.Http.StringContent($tp, [System.Text.Encoding]::UTF8, 'application/json')
            $tresp = $tc.PostAsync("$baseUrl/api/tts", $tcon).Result
            if ($tresp.IsSuccessStatusCode) {
              $bytes = $tresp.Content.ReadAsByteArrayAsync().Result
              $tmpMp3 = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "sigma-tts-$([guid]::NewGuid().ToString('N')).mp3")
              [System.IO.File]::WriteAllBytes($tmpMp3, $bytes)
              $win.Dispatcher.Invoke([Action]{
                try { $mediaPlayer.Stop(); $mediaPlayer.Open([Uri]::new($tmpMp3)); $mediaPlayer.Play() } catch {}
              })
              $playedEl = $true
            }
            $tc.Dispose()
          } catch {}
        }
        if (-not $playedEl -and $spoken) {
          try { $sapiSynth.SpeakAsyncCancelAll(); [void]$sapiSynth.SpeakAsync($spoken) } catch {}
        }
      }

      if ($json.shutdownSigma) {
        Start-Sleep -Milliseconds 1100
        $win.Dispatcher.Invoke([Action]{ $state.closingIntent = $true; $win.Close() })
      }
    } catch {
      $msg = $_.Exception.Message
      $win.Dispatcher.Invoke([Action]{
        $ReplyText.Text = "Server unreachable or command error: $msg"
        $TaskProgress.Value = 100
        $VerifyBadge.Text = 'ERROR'
        $VerifyBadge.Foreground = $conv.ConvertFromString('#F87171')
        Update-UiStatus 'Error' 'Command failed'
      })
    }
  } -ArgsList @($win, $state, $baseUrl, $trimmed, $screenAuth, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $ConfirmBar, $ConfirmPromptText, $BtnConfirmAlways, $MainCard, $MiniPill, $conv, $mediaPlayer, $sapiSynth)
}

function Send-ConfirmationChoice([bool]$approved, [bool]$alwaysAllow = $false) {
  $cid = $state.pendingConfirmId
  Hide-ConfirmationPrompt
  $null = Start-BgJob -Script {
    param($win, $baseUrl, $cid, $approved, $alwaysAllow, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $conv)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $c.Timeout = [TimeSpan]::FromSeconds(30)
      $body = (@{ id = $cid; approved = $approved; alwaysAllowScreen = $alwaysAllow } | ConvertTo-Json -Compress)
      $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
      $resp = $c.PostAsync("$baseUrl/api/task/confirm", $content).Result
      $json = $resp.Content.ReadAsStringAsync().Result | ConvertFrom-Json
      $c.Dispose()
      $win.Dispatcher.Invoke([Action]{
        if ($json.conversationId) { $state.activeConversationId = [string]$json.conversationId }
        if ($json.reply) {
          $prev = if ($ReplyText.Text -and $ReplyText.Text -notlike 'SIGMA online.*' -and $ReplyText.Text -notlike 'New conversation ready.*') { $ReplyText.Text + "`n`n" } else { '' }
          $updated = "$prev[You] $trimmed`n`n[SIGMA] $($json.reply)"
          if ($updated.Length -gt 8000) { $updated = $updated.Substring($updated.Length - 8000) }
          $ReplyText.Text = $updated
          $ReplyText.ScrollToEnd()
        }
        $TaskProgress.Value = 100
        if ($approved -and $json.verified -ne $false) {
          $StatusText.Text = 'Task Completed'; $MiniText.Text = 'SIGMA - Task Completed'
          $b = $conv.ConvertFromString('#34D399'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
          $TaskActionText.Text = 'Confirmed & verified'
          $VerifyBadge.Text = 'VERIFIED'; $VerifyBadge.Foreground = $b
        } elseif (-not $approved) {
          $StatusText.Text = 'Idle'; $MiniText.Text = 'SIGMA - Idle'
          $b = $conv.ConvertFromString('#D4D4D4'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
          $TaskActionText.Text = 'Action cancelled'
          $VerifyBadge.Text = 'CANCELLED'; $VerifyBadge.Foreground = $conv.ConvertFromString('#A3A3A3')
        }
      })
    } catch {}
  } -ArgsList @($win, $baseUrl, $cid, $approved, $alwaysAllow, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $conv)
}

function Observe-ScreenNow([string]$scope) {
  Set-LiveStatus 'Observing Screen' "Capturing $scope + running WinRT OCR..."
  $win.Dispatcher.Invoke([Action]{ $TaskProgress.Value = 35; $VerifyBadge.Text = 'OCR' })
  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $scope, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $conv)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $c.Timeout = [TimeSpan]::FromSeconds(45)
      $prompt = if ($scope -eq 'active') { 'Describe the active application window, visible text, buttons, errors, or helpful next action.' } else { 'Describe what is on my screen concisely and point out anything helpful or errors.' }
      $body = (@{ scope = $scope; prompt = $prompt; permissionGranted = $true; persistPermission = $false } | ConvertTo-Json -Compress)
      $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
      $resp = $c.PostAsync("$baseUrl/api/screen/observe", $content).Result
      $json = $resp.Content.ReadAsStringAsync().Result | ConvertFrom-Json
      $c.Dispose()
      $win.Dispatcher.Invoke([Action]{
        if ($json.conversationId) { $state.activeConversationId = [string]$json.conversationId }
        if ($json.reply) {
          $prev = if ($ReplyText.Text -and $ReplyText.Text -notlike 'SIGMA online.*' -and $ReplyText.Text -notlike 'New conversation ready.*') { $ReplyText.Text + "`n`n" } else { '' }
          $updated = "$prev[You] $trimmed`n`n[SIGMA] $($json.reply)"
          if ($updated.Length -gt 8000) { $updated = $updated.Substring($updated.Length - 8000) }
          $ReplyText.Text = $updated
          $ReplyText.ScrollToEnd()
        }
        $TaskProgress.Value = 100
        $winTitle = if ($json.activeWindow -and $json.activeWindow.title) { "$($json.activeWindow.processName): $($json.activeWindow.title)" } else { 'Screen inspected' }
        $StatusText.Text = 'Task Completed'; $MiniText.Text = 'SIGMA - Task Completed'
        $b = $conv.ConvertFromString('#34D399'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
        $TaskActionText.Text = $winTitle
        $VerifyBadge.Text = "OCR $($json.ocrChars)"; $VerifyBadge.Foreground = $conv.ConvertFromString('#60A5FA')
      })
    } catch {
      $msg = $_.Exception.Message
      $win.Dispatcher.Invoke([Action]{
        $StatusText.Text = 'Error'; $MiniText.Text = 'SIGMA - Error'
        $b = $conv.ConvertFromString('#F87171'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
        $TaskActionText.Text = 'Screen capture failed'
        $ReplyText.Text = "Screen observation failed: $msg"
        $TaskProgress.Value = 100
      })
    }
  } -ArgsList @($win, $state, $baseUrl, $scope, $ReplyText, $TaskProgress, $VerifyBadge, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $conv)
}

function Toggle-VoiceCapture {
  if ($state.isListening) { return }
  $state.isListening = $true
  Set-LiveStatus 'Listening' 'Speak now...'
  $win.Dispatcher.Invoke([Action]{
    $BtnVoice.Content = 'Listening...'
    $BtnMiniVoice.Content = '...'
    $TaskProgress.Value = 25
  })

  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $InputBox, $ReplyText, $TaskProgress, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $BtnVoice, $BtnMiniVoice, $conv)
    $wavPath = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "sigma-mic-$([guid]::NewGuid().ToString('N')).wav")
    try {
      $openRes = [SigmaNative.OverlayWin32]::MciSendString('open new Type waveaudio Alias sigmamic', $null, 0, [IntPtr]::Zero)
      if ($openRes -eq 0) {
        [void][SigmaNative.OverlayWin32]::MciSendString('set sigmamic time format ms bitspersample 16 channels 1 samplespersec 16000', $null, 0, [IntPtr]::Zero)
        [void][SigmaNative.OverlayWin32]::MciSendString('record sigmamic', $null, 0, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 4200
        [void][SigmaNative.OverlayWin32]::MciSendString('stop sigmamic', $null, 0, [IntPtr]::Zero)
        [void][SigmaNative.OverlayWin32]::MciSendString("save sigmamic `"$wavPath`"", $null, 0, [IntPtr]::Zero)
        [void][SigmaNative.OverlayWin32]::MciSendString('close sigmamic', $null, 0, [IntPtr]::Zero)
      }

      if ((Test-Path $wavPath) -and (Get-Item $wavPath).Length -gt 2000) {
        $c = New-Object System.Net.Http.HttpClient
        $c.Timeout = [TimeSpan]::FromSeconds(30)
        $b64 = [System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes($wavPath))
        $body = (@{ audioBase64 = $b64; mimeType = 'audio/wav'; source = 'overlay' } | ConvertTo-Json -Compress)
        $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
        $resp = $c.PostAsync("$baseUrl/api/voice/audio", $content).Result
        $c.Dispose()
        if ($resp.IsSuccessStatusCode) {
          $json = $resp.Content.ReadAsStringAsync().Result | ConvertFrom-Json
          $win.Dispatcher.Invoke([Action]{
            if ($json.transcript) { $InputBox.Text = [string]$json.transcript }
            if ($json.reply) { $ReplyText.Text = [string]$json.reply }
            $StatusText.Text = 'Task Completed'; $MiniText.Text = 'SIGMA - Task Completed'
            $b = $conv.ConvertFromString('#34D399'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
            $TaskActionText.Text = "Heard: $($json.transcript)"
            $TaskProgress.Value = 100
          })
          return
        }
      }

      Add-Type -AssemblyName System.Speech
      $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
      $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
      $rec.SetInputToDefaultAudioDevice()
      $res = $rec.Recognize([TimeSpan]::FromSeconds(4))
      $rec.Dispose()
      if ($res -and $res.Text) {
        $txt = $res.Text
        $win.Dispatcher.Invoke([Action]{ $InputBox.Text = $txt })
      }
    } catch {
      $msg = $_.Exception.Message
      $win.Dispatcher.Invoke([Action]{
        $StatusText.Text = 'Error'; $MiniText.Text = 'SIGMA - Error'
        $b = $conv.ConvertFromString('#F87171'); $StatusDot.Fill = $b; $MiniDot.Fill = $b
        $TaskActionText.Text = 'Mic unavailable'
        $ReplyText.Text = "Voice capture error: $msg"
      })
    } finally {
      $state.isListening = $false
      if (Test-Path $wavPath) { Remove-Item $wavPath -Force -ErrorAction SilentlyContinue }
      $win.Dispatcher.Invoke([Action]{
        $BtnVoice.Content = 'Voice'
        $BtnMiniVoice.Content = 'Mic'
      })
    }
  } -ArgsList @($win, $state, $baseUrl, $InputBox, $ReplyText, $TaskProgress, $StatusText, $MiniText, $StatusDot, $MiniDot, $TaskActionText, $BtnVoice, $BtnMiniVoice, $conv)
}

# Event wiring
$DragHeader.Add_MouseLeftButtonDown({ try { $win.DragMove(); Clamp-ToMonitor } catch {} })
$MiniPill.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($e.OriginalSource -is [System.Windows.Controls.Button] -or $e.OriginalSource -is [System.Windows.Controls.TextBlock] -and $e.OriginalSource.TemplatedParent -is [System.Windows.Controls.Button]) { return }
  try { $win.DragMove(); Clamp-ToMonitor } catch {}
})

$BtnMinimize.Add_Click({
  $state.isMinimized = $true
  $MainCard.Visibility = [System.Windows.Visibility]::Collapsed
  $MiniPill.Visibility = [System.Windows.Visibility]::Visible
  $win.Width = 225
  Clamp-ToMonitor
  Assert-TopMost
})

$BtnRestore.Add_Click({
  $state.isMinimized = $false
  $MiniPill.Visibility = [System.Windows.Visibility]::Collapsed
  $MainCard.Visibility = [System.Windows.Visibility]::Visible
  $win.Width = if ($state.isExpanded) { 400 } else { 372 }
  Clamp-ToMonitor
  Assert-TopMost
})

$BtnExpand.Add_Click({
  $state.isExpanded = -not $state.isExpanded
  $ExpandedPanel.Visibility = if ($state.isExpanded) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  $BtnExpand.Content = if ($state.isExpanded) { 'Compact' } else { 'Expand' }
  $win.Width = if ($state.isExpanded) { 400 } else { 372 }
  Clamp-ToMonitor
})

$BtnClose.Add_Click({
  $state.closingIntent = $true
  $win.Close()
})

$BtnSend.Add_Click({
  $t = $InputBox.Text
  $InputBox.Text = ''
  Invoke-SigmaCommand $t $false
})

$InputBox.Add_KeyDown({
  param($s, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Enter) {
    $t = $InputBox.Text
    $InputBox.Text = ''
    Invoke-SigmaCommand $t $false
    $e.Handled = $true
  }
})

$BtnVoice.Add_Click({ Toggle-VoiceCapture })
$BtnMiniVoice.Add_Click({ Toggle-VoiceCapture })
$BtnScreen.Add_Click({ Observe-ScreenNow 'full' })
$BtnActiveWin.Add_Click({ Observe-ScreenNow 'active' })
$BtnStatus.Add_Click({ Invoke-SigmaCommand 'pc performance' $false })
$BtnConfirmAllow.Add_Click({ Send-ConfirmationChoice $true $false })
$BtnConfirmAlways.Add_Click({ Send-ConfirmationChoice $true $true })
$BtnConfirmCancel.Add_Click({ Send-ConfirmationChoice $false $false })

$BtnNewChat.Add_Click({
  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $ChatPicker, $ReplyText, $ExpandedMetaText)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $content = New-Object System.Net.Http.StringContent('{"action":"new"}', [System.Text.Encoding]::UTF8, 'application/json')
      $raw = ($c.PostAsync("$baseUrl/api/conversations", $content).Result).Content.ReadAsStringAsync().Result
      $c.Dispose()
      $data = $raw | ConvertFrom-Json
      $win.Dispatcher.Invoke([Action]{
        $state.suppressPickerEvent = $true
        try {
          $ChatPicker.Items.Clear()
          $selIdx = 0; $i = 0
          foreach ($cv in $data.conversations) {
            $item = New-Object System.Windows.Controls.ComboBoxItem
            $item.Content = "$($cv.title) ($($cv.messageCount))"
            $item.Tag = [string]$cv.id
            [void]$ChatPicker.Items.Add($item)
            if ($data.activeConversation -and $cv.id -eq $data.activeConversation.id) { $selIdx = $i }
            $i++
          }
          if ($ChatPicker.Items.Count -gt 0) { $ChatPicker.SelectedIndex = $selIdx }
          if ($data.activeConversation) { $state.activeConversationId = [string]$data.activeConversation.id }
          $ReplyText.Text = 'New conversation started. Context is clean and isolated.'
          $ExpandedMetaText.Text = 'New session.'
        } finally { $state.suppressPickerEvent = $false }
      })
    } catch {}
  } -ArgsList @($win, $state, $baseUrl, $ChatPicker, $ReplyText, $ExpandedMetaText)
})

$ChatPicker.Add_SelectionChanged({
  if ($state.suppressPickerEvent) { return }
  $sel = $ChatPicker.SelectedItem
  if (-not $sel -or -not $sel.Tag) { return }
  $targetId = [string]$sel.Tag
  if ($targetId -eq $state.activeConversationId) { return }
  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $targetId, $ReplyText, $ExpandedMetaText)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $body = (@{ action = 'switch'; id = $targetId } | ConvertTo-Json -Compress)
      $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
      $raw = ($c.PostAsync("$baseUrl/api/conversations", $content).Result).Content.ReadAsStringAsync().Result
      $c.Dispose()
      $data = $raw | ConvertFrom-Json
      $win.Dispatcher.Invoke([Action]{
        if ($data.activeConversation) { $state.activeConversationId = [string]$data.activeConversation.id }
        if ($data.messages -and $data.messages.Count -gt 0) {
          $lines = @()
          foreach ($m in ($data.messages | Select-Object -Last 8)) {
            $who = if ($m.role -eq 'user') { 'You' } else { 'SIGMA' }
            $lines += "[$who] $($m.content)"
          }
          $ReplyText.Text = ($lines -join "`n`n")
          $ReplyText.ScrollToEnd()
        } else {
          $ReplyText.Text = "Restored empty conversation."
        }
        if ($data.activeConversation -and $data.activeConversation.projectName) {
          $ExpandedMetaText.Text = "Project: $($data.activeConversation.projectName) [$($data.activeConversation.projectTech)]`nFiles: $(($data.activeConversation.projectFiles -join ', '))"
        }
      })
    } catch {}
  } -ArgsList @($win, $state, $baseUrl, $targetId, $ReplyText, $ExpandedMetaText)
})

# Never allow OS minimization or dropping behind windows
$win.Add_StateChanged({
  if ($win.WindowState -eq [System.Windows.WindowState]::Minimized) {
    $win.WindowState = [System.Windows.WindowState]::Normal
    $state.isMinimized = $true
    $MainCard.Visibility = [System.Windows.Visibility]::Collapsed
    $MiniPill.Visibility = [System.Windows.Visibility]::Visible
    $win.Width = 225
    Clamp-ToMonitor
    Assert-TopMost
  }
})

$win.Add_Deactivated({ if (-not $state.closingIntent) { Assert-TopMost } })

$win.Add_Loaded({
  try {
    $src = [System.Windows.PresentationSource]::FromVisual($win)
    $dpiX = if ($src -and $src.CompositionTarget) { [Math]::Max(1.0, $src.CompositionTarget.TransformToDevice.M11) } else { 1.0 }
    $dpiY = if ($src -and $src.CompositionTarget) { [Math]::Max(1.0, $src.CompositionTarget.TransformToDevice.M22) } else { 1.0 }
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $win.Left = ($wa.Right / $dpiX) - $win.ActualWidth - 16
    $win.Top = ($wa.Bottom / $dpiY) - $win.ActualHeight - 16
  } catch {}
  Assert-TopMost

  # Initial settings load
  $null = Start-BgJob -Script {
    param($state, $baseUrl)
    try {
      $c = New-Object System.Net.Http.HttpClient
      $s = ($c.GetStringAsync("$baseUrl/api/settings").Result) | ConvertFrom-Json
      $c.Dispose()
      $state.ttsEnabled = [bool]$s.ttsEnabled
      $state.hasElevenLabs = [bool]$s.hasElevenLabsVoice
    } catch {}
  } -ArgsList @($state, $baseUrl)
  Load-ConversationsFromServer

  # Background SSE listener for real-time task & status updates
  $null = Start-BgJob -Script {
    param($win, $state, $baseUrl, $TaskProgress, $TaskActionText, $StatusText, $MiniText, $StatusDot, $MiniDot, $ExpandedMetaText, $ConfirmBar, $ConfirmPromptText, $BtnConfirmAlways, $MainCard, $MiniPill, $conv)
    $sseClient = New-Object System.Net.Http.HttpClient
    $sseClient.Timeout = [TimeSpan]::FromMilliseconds(-1)
    $state.sseClient = $sseClient
    while (-not $state.closingIntent) {
      try {
        $stream = $sseClient.GetStreamAsync("$baseUrl/api/events?role=overlay").Result
        $state.sseStream = $stream
        $readerSse = New-Object System.IO.StreamReader($stream)
        $evName = 'message'
        while (-not $readerSse.EndOfStream -and -not $state.closingIntent) {
          $line = $readerSse.ReadLine()
          if ($null -eq $line) { break }
          if ($line.StartsWith('event:')) {
            $evName = $line.Substring(6).Trim()
          } elseif ($line.StartsWith('data:')) {
            $jsonStr = $line.Substring(5).Trim()
            if (-not $jsonStr) { continue }
            $payload = $jsonStr | ConvertFrom-Json
            if ($evName -eq 'shutdown') {
              $win.Dispatcher.Invoke([Action]{ $state.closingIntent = $true; $win.Close() })
              break
            } elseif ($evName -eq 'activate') {
              $win.Dispatcher.Invoke([Action]{
                $state.isMinimized = $false
                $MiniPill.Visibility = [System.Windows.Visibility]::Collapsed
                $MainCard.Visibility = [System.Windows.Visibility]::Visible
                $win.Width = if ($state.isExpanded) { 400 } else { 372 }
                $win.Show()
                $win.Activate()
                $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
                if ($hwnd -ne [IntPtr]::Zero) {
                  [void][SigmaNative.OverlayWin32]::ShowWindow($hwnd, 5)
                  [void][SigmaNative.OverlayWin32]::SetWindowPos($hwnd, [SigmaNative.OverlayWin32]::HWND_TOPMOST, 0, 0, 0, 0, [SigmaNative.OverlayWin32]::SWP_NOMOVE -bor [SigmaNative.OverlayWin32]::SWP_NOSIZE -bor [SigmaNative.OverlayWin32]::SWP_SHOWWINDOW)
                }
              })
            } elseif ($evName -eq 'status') {
              $st = [string]$payload.status
              $act = [string]$payload.currentAction
              $hex = switch ($st) {
                'Listening'           { '#38D9FF' }
                'Thinking'            { '#F5F5F5' }
                'Working'             { '#FBBF24' }
                'Observing Screen'    { '#60A5FA' }
                'Awaiting Permission' { '#F59E0B' }
                'Task Completed'      { '#34D399' }
                'Error'               { '#F87171' }
                default               { '#D4D4D4' }
              }
              $win.Dispatcher.Invoke([Action]{
                $StatusText.Text = $st; $MiniText.Text = "SIGMA - $st"
                $b = $conv.ConvertFromString($hex); $StatusDot.Fill = $b; $MiniDot.Fill = $b
                if ($act) { $TaskActionText.Text = $act }
              })
            } elseif ($evName -eq 'task') {
              $win.Dispatcher.Invoke([Action]{
                $TaskProgress.Value = [double]$payload.progress
                if ($payload.currentAction) { $TaskActionText.Text = [string]$payload.currentAction }
                if ($payload.finishedAt) {
                  [void]$state.recentList.Insert(0, "$($payload.status): $($payload.title)")
                  if ($state.recentList.Count -gt 5) { $state.recentList.RemoveAt(5) }
                  $ExpandedMetaText.Text = ($state.recentList -join "`n")
                }
              })
            } elseif ($evName -eq 'confirmation') {
              $win.Dispatcher.Invoke([Action]{
                $state.pendingConfirmId = [string]$payload.id
                $state.pendingConfirmKind = [string]$payload.kind
                $ConfirmPromptText.Text = [string]$payload.prompt
                $BtnConfirmAlways.Visibility = if ($state.pendingConfirmKind -eq 'screen_permission') { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
                $ConfirmBar.Visibility = [System.Windows.Visibility]::Visible
                if ($state.isMinimized) {
                  $state.isMinimized = $false
                  $MiniPill.Visibility = [System.Windows.Visibility]::Collapsed
                  $MainCard.Visibility = [System.Windows.Visibility]::Visible
                  $win.Width = 372
                }
              })
            }
          }
        }
      } catch {
        Start-Sleep -Milliseconds 1500
      }
    }
    $sseClient.Dispose()
  } -ArgsList @($win, $state, $baseUrl, $TaskProgress, $TaskActionText, $StatusText, $MiniText, $StatusDot, $MiniDot, $ExpandedMetaText, $ConfirmBar, $ConfirmPromptText, $BtnConfirmAlways, $MainCard, $MiniPill, $conv)

  if ($SmokeTest) {
    $script:tClose = New-Object System.Windows.Threading.DispatcherTimer
    $script:tClose.Interval = [TimeSpan]::FromMilliseconds(1200)
    $script:tClose.Add_Tick({
      param($sender, $e)
      $sender.Stop()
      $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
      [Console]::Out.WriteLine("OVERLAY_SMOKE_OK HWND=$hwnd TOPMOST=$($win.Topmost) WIDTH=$($win.ActualWidth) HEIGHT=$($win.ActualHeight)")
      $state.closingIntent = $true
      $win.Close()
    })
    $script:tClose.Start()
  }
})

# Low-CPU TopMost watchdog (every 1.8s, NOACTIVATE so it never steals focus)
$topTimer = New-Object System.Windows.Threading.DispatcherTimer
$topTimer.Interval = [TimeSpan]::FromMilliseconds(1800)
$topTimer.Add_Tick({ Assert-TopMost })
$topTimer.Start()

$win.Add_Closing({
  $state.closingIntent = $true
  $topTimer.Stop()
  try { if ($state.sseStream) { $state.sseStream.Dispose() } } catch {}
  try { if ($state.sseClient) { $state.sseClient.CancelPendingRequests(); $state.sseClient.Dispose() } } catch {}
  try { $sapiSynth.Dispose() } catch {}
  try { $mediaPlayer.Close() } catch {}
  try { $http.Dispose() } catch {}
})

[void]$win.ShowDialog()
try { $mutex.ReleaseMutex() } catch {}
try { $mutex.Dispose() } catch {}
[Environment]::Exit(0)
