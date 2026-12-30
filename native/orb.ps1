# dsh-activity-orb companion: an always-on-top character that shows what the
# agent is doing. There is no panel: the picture alone carries the state.
#
# This file is pure ASCII on purpose. Windows PowerShell 5.1 decodes a BOM-less
# script with the ANSI code page, so any non-ASCII byte here would be misread;
# snapshots are read as UTF-8.
#
# The window is exactly the picture (200x200) and never resizes. The picture's
# own alpha is the silhouette, so nothing is clipped and no border is drawn.
param(
  [Parameter(Mandatory = $true)][string]$StatePath,
  [Parameter(Mandatory = $true)][string]$RunnerPath,
  [Parameter(Mandatory = $true)][string]$WindowPath,
  [Parameter(Mandatory = $true)][string]$RunId,
  [string]$Lang = 'zh',
  [string]$ExePath = '',
  # Opt-in latency tracing: each applied face appends "<state ts> <applied at> <art>".
  [string]$DiagPath = ''
)

$ErrorActionPreference = 'Stop'

$BallSize = 200
$TickMs = 60
$OfflineAfterMs = 1500
# Panel-sized window origin used by builds that still had the hover panel.
$LegacyPanelWidth = 372
$LegacyPanelHeight = 620
$FaceKeys = @('think', 'running', 'wait', 'error', 'done', 'idle', 'offline')
$script:UiEnglish = $Lang -eq 'en'
$script:DshExePath = $ExePath

Add-Type -Namespace OrbNative -Name Win -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr hWnd, int cmd);
'@
[void][OrbNative.Win]::SetProcessDPIAware()

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="DSH Activity Orb"
        Width="200" Height="200"
        WindowStyle="None" AllowsTransparency="True" Background="{x:Null}"
        ShowInTaskbar="False" Topmost="True" ResizeMode="NoResize"
        WindowStartupLocation="Manual" UseLayoutRounding="True">
  <Grid x:Name="Root">
    <Grid x:Name="Ball" Width="200" Height="200" Background="Transparent"
          HorizontalAlignment="Right" VerticalAlignment="Bottom" Cursor="Hand">
      <Image x:Name="BallImage" Stretch="Uniform" RenderOptions.BitmapScalingMode="HighQuality"/>
      <!-- Fallback face, shown only when no usable art file loaded. -->
      <Ellipse x:Name="BallFallback" Width="170" Height="170" Visibility="Collapsed">
        <Ellipse.Fill>
          <RadialGradientBrush GradientOrigin="0.3,0.26" Center="0.34,0.3" RadiusX="0.9" RadiusY="0.9">
            <GradientStop Color="#4C86FF" Offset="0"/>
            <GradientStop Color="#1B37A8" Offset="0.72"/>
            <GradientStop Color="#12246E" Offset="1"/>
          </RadialGradientBrush>
        </Ellipse.Fill>
      </Ellipse>
    </Grid>
  </Grid>
</Window>
'@

# Load every face that exists. A missing or unreadable file only removes that key;
# the renderer then falls back through the chain in Resolve-Face.
function Load-Faces {
  $table = @{}
  $root = Join-Path $PSScriptRoot 'images'
  foreach ($key in $FaceKeys) {
    $file = Join-Path $root ($key + '.png')
    if (-not (Test-Path -LiteralPath $file)) { continue }
    try {
      $bitmap = New-Object System.Windows.Media.Imaging.BitmapImage
      $bitmap.BeginInit()
      $bitmap.UriSource = New-Object System.Uri ($file)
      $bitmap.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
      $bitmap.CreateOptions = [System.Windows.Media.Imaging.BitmapCreateOptions]::IgnoreImageCache
      $bitmap.EndInit()
      $bitmap.Freeze()
      $table[$key] = $bitmap
    } catch {
      # Ignore a broken face; the fallback chain covers it.
    }
  }
  return $table
}

function Resolve-Face {
  param([string]$Art)
  foreach ($key in @($Art, 'running')) {
    if ([string]::IsNullOrEmpty($key)) { continue }
    if ($script:Faces.ContainsKey($key)) { return $script:Faces[$key] }
  }
  return $null
}

function Save-WindowPosition {
  $tempPath = $WindowPath + '.' + $RunId + '.tmp'
  try {
    # The picture's bottom-right corner: unaffected by any future size change.
    $payload = @{ right = [double]$script:AnchorRight; bottom = [double]$script:AnchorBottom } |
      ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($tempPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
    if (-not [System.IO.File]::Exists($WindowPath)) {
      try {
        [System.IO.File]::Move($tempPath, $WindowPath)
        return
      } catch {
        # Another orb may have saved a position since the existence check.
        if (-not [System.IO.File]::Exists($WindowPath)) { throw }
      }
    }
    [System.IO.File]::Replace($tempPath, $WindowPath, [NullString]::Value)
  } catch {
  } finally {
    try { [System.IO.File]::Delete($tempPath) } catch { }
  }
}

function Restore-WindowPosition {
  $primary = [System.Windows.SystemParameters]::WorkArea
  $screenLeft = [double][System.Windows.SystemParameters]::VirtualScreenLeft
  $screenTop = [double][System.Windows.SystemParameters]::VirtualScreenTop
  $screenRight = $screenLeft + [double][System.Windows.SystemParameters]::VirtualScreenWidth
  $screenBottom = $screenTop + [double][System.Windows.SystemParameters]::VirtualScreenHeight
  $right = [double]::NaN
  $bottom = [double]::NaN
  try {
    if (Test-Path -LiteralPath $WindowPath) {
      $saved = [System.IO.File]::ReadAllText($WindowPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      if ($null -ne $saved.right -and $null -ne $saved.bottom) {
        $right = [double]$saved.right
        $bottom = [double]$saved.bottom
      } elseif ($null -ne $saved.left -and $null -ne $saved.top) {
        # Older files stored the panel-sized window origin; convert once.
        $right = [double]$saved.left + $LegacyPanelWidth
        $bottom = [double]$saved.top + $LegacyPanelHeight
      }
    }
  } catch {
  }
  $valid = ($right -eq $right) -and ($bottom -eq $bottom) -and
    ($right -gt ($screenLeft + $BallSize)) -and ($right -le ($screenRight + 40)) -and
    ($bottom -gt ($screenTop + $BallSize)) -and ($bottom -le ($screenBottom + 40))
  if ($valid) {
    $script:AnchorRight = $right
    $script:AnchorBottom = $bottom
  } else {
    $script:AnchorRight = $primary.Right - 12
    $script:AnchorBottom = $primary.Bottom - 12
  }
}

function Reset-WindowPosition {
  $primary = [System.Windows.SystemParameters]::WorkArea
  $script:AnchorRight = $primary.Right - 12
  $script:AnchorBottom = $primary.Bottom - 12
  Apply-Bounds
  Save-WindowPosition
}

function Apply-Bounds {
  $script:Window.Width = $BallSize
  $script:Window.Height = $BallSize
  $script:Window.Left = $script:AnchorRight - $BallSize
  $script:Window.Top = $script:AnchorBottom - $BallSize
}

function Bring-DshToFront {
  try {
    $windowed = @(Get-Process | Where-Object {
      $_.MainWindowHandle -ne [IntPtr]::Zero
    })
    $target = $null
    if (-not [string]::IsNullOrEmpty($script:DshExePath)) {
      foreach ($candidate in $windowed) {
        try {
          if ($candidate.Path -ieq $script:DshExePath) {
            $target = $candidate
            break
          }
        } catch {
        }
      }
    }
    if ($null -eq $target) {
      $target = $windowed | Where-Object {
        $_.ProcessName -like '*DeepSeek*'
      } | Select-Object -First 1
    }
    if ($null -ne $target) {
      [void][OrbNative.Win]::ShowWindowAsync($target.MainWindowHandle, 9)
      [void][OrbNative.Win]::SetForegroundWindow($target.MainWindowHandle)
    }
  } catch {
  }
}

function Set-OrbFace {
  param([string]$Art, [long]$SnapshotTime)

  if ($Art -eq $script:LastArt) { return }
  $face = Resolve-Face $Art
  if ($null -ne $face) {
    $script:BallImage.Source = $face
    $script:BallImage.Visibility = 'Visible'
    $script:BallFallback.Visibility = 'Collapsed'
  } else {
    $script:BallImage.Source = $null
    $script:BallImage.Visibility = 'Collapsed'
    $script:BallFallback.Visibility = 'Visible'
  }
  $script:LastArt = $Art

  if ($SnapshotTime -gt 0 -and -not [string]::IsNullOrEmpty($DiagPath)) {
    try {
      Add-Content -LiteralPath $DiagPath -Value (
        '{0} {1} {2}' -f $SnapshotTime, [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(), $Art)
    } catch {
    }
  }
}

function Read-Snapshot {
  # Allow the host to atomically replace the file while the viewer has it open.
  $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
  $stream = [System.IO.File]::Open($StatePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
  try {
    $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
    try {
      return ($reader.ReadToEnd() | ConvertFrom-Json)
    } finally {
      $reader.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

# The normal 60 ms tick checks the modification time without parsing JSON.
function Update-Orb {
  if ($script:Finished) { return }
  try {
    $fileStamp = [System.IO.File]::GetLastWriteTimeUtc($StatePath).Ticks
    if ($fileStamp -eq $script:LastFileStamp -and $script:ReadFailureAt -lt 0) { return }
    $state = Read-Snapshot
    if ([string]$state.runId -ne $RunId -or $FaceKeys -notcontains [string]$state.art) {
      throw 'Snapshot is missing a valid run ID or face'
    }
    Set-OrbFace -Art ([string]$state.art) -SnapshotTime ([long]$state.ts)
    $script:LastFileStamp = $fileStamp
    $script:ReadFailureAt = -1
  } catch {
    $now = $script:Clock.ElapsedMilliseconds
    if ($script:ReadFailureAt -lt 0) { $script:ReadFailureAt = $now }
    if ($script:LastArt -eq '' -or ($now - $script:ReadFailureAt) -ge $OfflineAfterMs) {
      Set-OrbFace -Art 'offline'
    }
  }
}

function Test-HostAlive {
  if ($script:TickCounter % 30 -ne 0) { return }
  $runner = $null
  try {
    $raw = [System.IO.File]::ReadAllText($RunnerPath, [System.Text.Encoding]::UTF8)
    $runner = $raw | ConvertFrom-Json
  } catch {
    $script:Finished = $true
    return
  }
  if ($null -eq $runner) { $script:Finished = $true; return }
  if ([string]$runner.runId -ne $RunId) { $script:Finished = $true; return }
  # Cache the process object: Get-Process costs tens of milliseconds and would
  # stall the dispatcher every time it ran. HasExited is a single cheap syscall.
  $runnerPid = [int]$runner.pid
  if ($null -eq $script:HostProcess -or $script:HostPid -ne $runnerPid) {
    try {
      $script:HostProcess = [System.Diagnostics.Process]::GetProcessById($runnerPid)
      $script:HostPid = $runnerPid
    } catch {
      $script:HostProcess = $null
      $script:Finished = $true
      return
    }
  }
  try {
    if ($script:HostProcess.HasExited) { $script:Finished = $true }
  } catch {
    $script:Finished = $true
  }
}

# ---------------------------------------------------------------- compose UI
$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$script:Window = [Windows.Markup.XamlReader]::Load($reader)
$script:Ball = $script:Window.FindName('Ball')
$script:BallImage = $script:Window.FindName('BallImage')
$script:BallFallback = $script:Window.FindName('BallFallback')

$script:Faces = Load-Faces
$script:LastArt = ''
$script:LastFileStamp = [long]0
$script:ReadFailureAt = -1
$script:Clock = [System.Diagnostics.Stopwatch]::StartNew()
$script:HostProcess = $null
$script:HostPid = 0
$script:TickCounter = 0
$script:Finished = $false

$script:Ball.Add_MouseLeftButtonDown({
    $before = "$([double]$script:Window.Left),$([double]$script:Window.Top)"
    try { $script:Window.DragMove() } catch { }
    $after = "$([double]$script:Window.Left),$([double]$script:Window.Top)"
    if ($before -eq $after) {
      Bring-DshToFront
    } else {
      $script:AnchorRight = [double]$script:Window.Left + [double]$script:Window.Width
      $script:AnchorBottom = [double]$script:Window.Top + [double]$script:Window.Height
      Apply-Bounds
      Save-WindowPosition
    }
  })
$script:Ball.Add_MouseRightButtonUp({ $script:Menu.IsOpen = $true })

$script:Menu = New-Object System.Windows.Controls.ContextMenu
function Get-UiText {
  param([string]$English, [int[]]$ChineseCodes)
  if ($script:UiEnglish) { return $English }
  $builder = New-Object System.Text.StringBuilder
  foreach ($code in $ChineseCodes) { [void]$builder.Append([char]$code) }
  return $builder.ToString()
}
$openItem = New-Object System.Windows.Controls.MenuItem
$openItem.Header = (Get-UiText 'Open' @(0x6253, 0x5F00)) + ' DSH'
$openItem.Add_Click({ Bring-DshToFront })
[void]$script:Menu.Items.Add($openItem)
$resetItem = New-Object System.Windows.Controls.MenuItem
$resetItem.Header = Get-UiText 'Reset position' @(0x91CD, 0x7F6E, 0x4F4D, 0x7F6E)
$resetItem.Add_Click({ Reset-WindowPosition })
[void]$script:Menu.Items.Add($resetItem)
[void]$script:Menu.Items.Add((New-Object System.Windows.Controls.Separator))
$quitItem = New-Object System.Windows.Controls.MenuItem
$quitItem.Header = Get-UiText 'Quit orb' @(0x9000, 0x51FA, 0x6D3B, 0x52A8, 0x7403)
$quitItem.Add_Click({ $script:Finished = $true })
[void]$script:Menu.Items.Add($quitItem)
$script:Ball.ContextMenu = $script:Menu

$script:Timer = New-Object System.Windows.Threading.DispatcherTimer
$script:Timer.Interval = [TimeSpan]::FromMilliseconds($TickMs)
$script:Timer.Add_Tick({
    try {
      $script:TickCounter = $script:TickCounter + 1
      Test-HostAlive
      if ($script:Finished) {
        $script:Timer.Stop()
        $script:Window.Close()
        return
      }
      Update-Orb
    } catch {
      # A malformed snapshot must not take the orb down with it.
    }
  })

Restore-WindowPosition
Apply-Bounds

$script:Window.Add_Loaded({
    try { Update-Orb } catch { }
    $script:Timer.Start()
  })

[void]$script:Window.ShowDialog()
