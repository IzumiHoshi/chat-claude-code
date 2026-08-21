#!/usr/bin/env pwsh
#Requires -Version 5.1

<#
.SYNOPSIS
    wechat-claude-code cross-platform daemon manager

.DESCRIPTION
    Manages the wechat-claude-code bridge as a persistent background service.

    Supports:
      - Windows:  background process (default, no admin) or Windows Service (install-service)
      - macOS:    launchd agent (~/Library/LaunchAgents/com.wechat-claude-code.bridge.plist)
      - Linux:    systemd --user unit (falls back to nohup when systemd user session is unavailable)

    Replaces the legacy bash daemon.sh with a PowerShell equivalent that runs natively
    on Windows (Windows PowerShell 5.1 or PowerShell Core 7+).

.EXAMPLE
    ./daemon.ps1 start
    ./daemon.ps1 stop
    ./daemon.ps1 status
    ./daemon.ps1 logs
    ./daemon.ps1 install-service    # Windows only - register as Windows Service
    ./daemon.ps1 uninstall-service  # Windows only
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('start', 'stop', 'restart', 'status', 'logs', 'install-service', 'uninstall-service', 'help')]
    [string]$Command = 'help'
)

$ErrorActionPreference = 'Stop'

# =============================================================================
# Platform detection
# =============================================================================

function Get-Platform {
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        if ($IsWindows) { return 'Windows' }
        if ($IsMacOS)   { return 'macOS' }
        if ($IsLinux)   { return 'Linux' }
    }
    # Windows PowerShell 5.1 fallback (no $IsWindows / $IsMacOS / $IsLinux)
    if ([Environment]::OSVersion.Platform -eq 'Win32NT') { return 'Windows' }
    return 'Unknown'
}

$Platform = Get-Platform

# =============================================================================
# Constants and paths
# =============================================================================

$ServiceName = 'wechat-claude-code'
$PlistLabel  = 'com.wechat-claude-code.bridge'

$UserHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }
$DataDir    = Join-Path $UserHome '.wechat-claude-code'
$LogDir     = Join-Path $DataDir 'logs'
$PidFile    = Join-Path $DataDir "$ServiceName.pid"
$StdoutLog  = Join-Path $LogDir 'stdout.log'
$StderrLog  = Join-Path $LogDir 'stderr.log'

# Project layout: <project>/scripts/daemon.ps1 -> <project>
$ScriptDir  = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Definition }
$ProjectDir = Split-Path -Parent $ScriptDir
$EntryPoint = Join-Path $ProjectDir 'dist/main.js'

# =============================================================================
# Common helpers
# =============================================================================

function Get-NodeBinary {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) { return $node.Source }

    if ($Platform -eq 'Windows') {
        $candidates = @(
            (Join-Path $env:ProgramFiles 'nodejs/node.exe'),
            (Join-Path ${env:ProgramFiles(x86)} 'nodejs/node.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs/nodejs/node.exe')
        )
    } else {
        $candidates = @(
            '/usr/bin/node',
            '/usr/local/bin/node',
            '/opt/homebrew/bin/node',
            (Join-Path $UserHome '.nvm/versions/node/current/bin/node')
        )
    }
    foreach ($c in $candidates) {
        if (Test-Path $c) { return $c }
    }
    return $null
}

function Test-ProcessRunning {
    # NOTE: parameter must not be named "Pid"/"PID" — that collides with PowerShell's
    # automatic $PID variable and silently fails to bind.
    param([int]$Id)
    if ($Id -le 0) { return $false }
    return $null -ne (Get-Process -Id $Id -ErrorAction SilentlyContinue)
}

function Read-PidFile {
    if (-not (Test-Path $PidFile)) {
        return @{ Pid = 0; Valid = $false; Reason = 'missing' }
    }
    $content = (Get-Content $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ([string]::IsNullOrEmpty($content)) {
        return @{ Pid = 0; Valid = $false; Reason = 'empty' }
    }
    $id = 0
    if (-not [int]::TryParse($content, [ref]$id)) {
        return @{ Pid = 0; Valid = $false; Reason = 'invalid' }
    }
    return @{ Pid = $id; Valid = $true }
}

function Get-DaemonStatus {
    $info = Read-PidFile
    if (-not $info.Valid) {
        return @{ Running = $false; Pid = 0; Reason = $info.Reason }
    }
    if (Test-ProcessRunning -Id $info.Pid) {
        return @{ Running = $true; Pid = $info.Pid }
    }
    return @{ Running = $false; Pid = $info.Pid; Reason = 'stale' }
}

function Get-AnthropicEnvVars {
    $vars = @()
    foreach ($name in @('ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_API_KEY')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if (-not [string]::IsNullOrEmpty($value)) {
            $vars += [PSCustomObject]@{ Name = $name; Value = $value }
        }
    }
    return $vars
}

function Ensure-LogDir {
    if (-not (Test-Path $LogDir)) {
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    }
}

function Remove-PidFile {
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

function Get-ReasonText {
    param($Reason)
    switch ($Reason) {
        'missing' { 'Not running (no PID file)' }
        'empty'   { 'Not running (invalid PID file)' }
        'invalid' { 'Not running (invalid PID file)' }
        'stale'   { 'Not running (stale PID file)' }
        default   { 'Not running' }
    }
}

# =============================================================================
# Windows: platform helpers
# =============================================================================

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p  = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-WinServiceInstalled {
    return $null -ne (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)
}

# =============================================================================
# Windows: direct mode (background process, no admin)
# =============================================================================

function Start-WinDirect {
    $status = Get-DaemonStatus
    if ($status.Running) {
        Write-Host "Already running (PID: $($status.Pid))"
        return
    }
    if (Test-Path $PidFile) { Remove-PidFile }

    $nodeBin = Get-NodeBinary
    if (-not $nodeBin) { throw "Node.js not found. Install Node.js or ensure 'node' is on PATH." }
    if (-not (Test-Path $EntryPoint)) { throw "Entry point not found: $EntryPoint. Build the project first (npm run build)." }
    Ensure-LogDir

    Write-Host "Starting wechat-claude-code daemon (direct mode)..."

    # Start-Process on Windows handles .exe paths; arguments are joined safely.
    $proc = Start-Process -FilePath $nodeBin `
        -ArgumentList @("`"$EntryPoint`"", 'start') `
        -WorkingDirectory $ProjectDir `
        -RedirectStandardOutput $StdoutLog `
        -RedirectStandardError $StderrLog `
        -WindowStyle Hidden `
        -PassThru

    # Wait briefly so the process initializes, then check using the Process object's
    # own HasExited flag. (Querying via Get-Process -Id can race against PID
    # registration on Windows and report the process as dead when it's not.)
    Start-Sleep -Seconds 2
    $proc.Refresh()

    if ($proc.HasExited) {
        $exitCode = if ($null -ne $proc.ExitCode) { $proc.ExitCode } else { 'unknown' }
        throw "Process exited immediately with code $exitCode. Check logs: $StderrLog"
    }

    if (-not $proc.Id -or $proc.Id -le 0) {
        throw "Could not determine process ID. Check logs: $StderrLog"
    }

    $proc.Id | Out-File -FilePath $PidFile -Encoding ASCII -NoNewline
    Write-Host "Started (PID: $($proc.Id))"
    Write-Host "Logs: $StdoutLog"
}

function Stop-WinDirect {
    $info = Read-PidFile
    if (-not $info.Valid) {
        if ($info.Reason -eq 'empty') {
            Write-Host "Not running (invalid PID file)"
            Remove-PidFile
        } else {
            Write-Host "Not running (no PID file)"
        }
        return
    }

    if (Test-ProcessRunning -Id $info.Pid) {
        Stop-Process -Id $info.Pid -Force -ErrorAction SilentlyContinue
        # Give it a moment to exit cleanly
        $count = 0
        while ((Test-ProcessRunning -Id $info.Pid) -and ($count -lt 10)) {
            Start-Sleep -Seconds 1
            $count++
        }
        if (Test-ProcessRunning -Id $info.Pid) {
            Stop-Process -Id $info.Pid -Force -ErrorAction SilentlyContinue
        }
        Write-Host "Stopped (PID: $($info.Pid))"
    } else {
        Write-Host "Process not running (cleaning up PID file)"
    }
    Remove-PidFile
}

# =============================================================================
# Windows: Windows Service mode (requires admin to install)
# =============================================================================

function Install-WinService {
    if (-not (Test-IsAdmin)) {
        throw "Installing the Windows Service requires administrator privileges. Re-run PowerShell as Administrator."
    }
    $nodeBin = Get-NodeBinary
    if (-not $nodeBin) { throw "Node.js not found" }
    if (-not (Test-Path $EntryPoint)) {
        throw "Entry point not found: $EntryPoint. Build the project first (npm run build)."
    }

    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    Ensure-LogDir

    # Wrapper script that the service invokes. Escapes single quotes by doubling them
    # (PowerShell single-quoted string escape rule).
    $wrapper  = Join-Path $DataDir 'service-wrapper.ps1'
    $nodeEsc  = $nodeBin -replace "'", "''"
    $entryEsc = $EntryPoint -replace "'", "''"
    $projEsc  = $ProjectDir -replace "'", "''"

    $wrapperContent = @"
#Requires -Version 5.1
`$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath '$projEsc'
& '$nodeEsc' '$entryEsc' start
"@
    Set-Content -Path $wrapper -Value $wrapperContent -Encoding UTF8

    if (Test-WinServiceInstalled) {
        & sc.exe delete $ServiceName | Out-Null
        Start-Sleep -Seconds 2
    }

    New-Service -Name $ServiceName `
        -BinaryPathName "powershell.exe -ExecutionPolicy Bypass -File `"$wrapper`"" `
        -DisplayName 'WeChat Claude Code Bridge' `
        -Description 'WeChat to Claude Code bridge service' `
        -StartupType Automatic | Out-Null

    Write-Host "Installed as Windows Service"
    Write-Host "Start with: '$PSCommandPath start' or 'Start-Service $ServiceName'"
}

function Uninstall-WinService {
    if (-not (Test-IsAdmin)) {
        throw "Removing the Windows Service requires administrator privileges."
    }
    if (-not (Test-WinServiceInstalled)) {
        Write-Host "Service not installed"
        return
    }
    Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
    & sc.exe delete $ServiceName | Out-Null
    Write-Host "Uninstalled Windows Service"
}

function Start-WinService {
    if (-not (Test-WinServiceInstalled)) {
        throw "Service not installed. Run '$PSCommandPath install-service' first (as Administrator)."
    }
    Start-Service -Name $ServiceName
    Write-Host "Started wechat-claude-code daemon (Windows Service)"
}

function Stop-WinService {
    if (-not (Test-WinServiceInstalled)) {
        Write-Host "Service not installed"
        return
    }
    Stop-Service -Name $ServiceName -Force
    Write-Host "Stopped wechat-claude-code daemon (Windows Service)"
}

# =============================================================================
# Windows: dispatcher
# =============================================================================

function Start-Windows {
    if (Test-WinServiceInstalled) { Start-WinService } else { Start-WinDirect }
}

function Stop-Windows {
    if (Test-WinServiceInstalled) { Stop-WinService } else { Stop-WinDirect }
}

function Show-WinStatus {
    if (Test-WinServiceInstalled) {
        $svc = Get-Service -Name $ServiceName
        if ($svc.Status -eq 'Running') {
            $wmi = Get-WmiObject -Class Win32_Service -Filter "Name='$ServiceName'" -ErrorAction SilentlyContinue
            $procId = if ($wmi) { $wmi.ProcessId } else { 0 }
            if ($procId -and $procId -ne 0) {
                Write-Host "Running (PID: $procId, Windows Service)"
            } else {
                Write-Host "Running (Windows Service)"
            }
        } else {
            Write-Host "Stopped (Windows Service installed; status: $($svc.Status))"
        }
    } else {
        $status = Get-DaemonStatus
        if ($status.Running) {
            Write-Host "Running (PID: $($status.Pid), direct mode)"
        } else {
            Write-Host (Get-ReasonText $status.Reason)
        }
    }
}

function Show-WinLogs {
    if (-not (Test-Path $LogDir)) {
        Write-Host "No logs found"
        return
    }
    $any = $false
    foreach ($f in @('stdout.log', 'stderr.log')) {
        $path = Join-Path $LogDir $f
        if (Test-Path $path) {
            $any = $true
            Write-Host "=== $f ==="
            Get-Content $path -Tail 50 -ErrorAction SilentlyContinue
            Write-Host ''
        }
    }
    if (-not $any) { Write-Host "No logs found" }
}

# =============================================================================
# macOS: launchd
# =============================================================================

function Get-MacPlistPath {
    Join-Path $UserHome "Library/LaunchAgents/$PlistLabel.plist"
}

function Start-Mac {
    $plist = Get-MacPlistPath
    if (Test-Path $plist) {
        Write-Host "Plist already loaded"
        return
    }
    $nodeBin = Get-NodeBinary
    if (-not $nodeBin) { throw "Node.js not found" }
    if (-not (Test-Path $EntryPoint)) {
        throw "Entry point not found: $EntryPoint. Build the project first (npm run build)."
    }
    Ensure-LogDir

    $plistDir = Split-Path -Parent $plist
    if (-not (Test-Path $plistDir)) { New-Item -ItemType Directory -Path $plistDir -Force | Out-Null }

    $envXml = ''
    foreach ($v in (Get-AnthropicEnvVars)) {
        $envXml += "    <key>$($v.Name)</key>`n    <string>$($v.Value)</string>`n"
    }
    $nodeDir = Split-Path -Parent $nodeBin

    $plistContent = @"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$PlistLabel</string>
  <key>ProgramArguments</key>
  <array>
    <string>$nodeBin</string>
    <string>$EntryPoint</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ProjectDir</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$StdoutLog</string>
  <key>StandardErrorPath</key>
  <string>$StderrLog</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$UserHome/.local/bin:${nodeDir}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
$envXml  </dict>
</dict>
</plist>
"@
    Set-Content -Path $plist -Value $plistContent -Encoding UTF8
    & launchctl load $plist
    Write-Host "Started wechat-claude-code daemon (macOS launchd)"
}

function Stop-Mac {
    $plist = Get-MacPlistPath
    $uid = & id -u
    & launchctl bootout "gui/${uid}/${PlistLabel}" 2>$null
    Remove-Item $plist -Force -ErrorAction SilentlyContinue
    Write-Host "Stopped wechat-claude-code daemon (macOS launchd)"
}

function Show-MacStatus {
    $plist = Get-MacPlistPath
    if (Test-Path $plist) {
        $pid = & pgrep -f 'dist/main.js start' 2>$null | Select-Object -First 1
        if ($pid) { Write-Host "Running (PID: $pid)" } else { Write-Host "Loaded but not running" }
    } else {
        Write-Host "Not running"
    }
}

function Show-MacLogs {
    if (-not (Test-Path $LogDir)) { Write-Host "No logs found"; return }
    $latest = Get-ChildItem -Path $LogDir -Filter 'bridge-*.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest) {
        Get-Content $latest.FullName -Tail 100
    } else {
        foreach ($f in @('stdout.log', 'stderr.log')) {
            $path = Join-Path $LogDir $f
            if (Test-Path $path) {
                Write-Host "=== $f ==="
                Get-Content $path -Tail 30
            }
        }
    }
}

# =============================================================================
# Linux: systemd with direct fallback
# =============================================================================

function Get-LinuxServiceFile {
    Join-Path $UserHome ".config/systemd/user/$ServiceName.service"
}

function Test-LinuxSystemd {
    & systemctl --user list-units 2>$null
    return ($LASTEXITCODE -eq 0)
}

function Install-LinuxServiceFile {
    $svcFile = Get-LinuxServiceFile
    $svcDir  = Split-Path -Parent $svcFile
    $nodeBin = Get-NodeBinary
    if (-not $nodeBin) { throw "Node.js not found" }
    if (-not (Test-Path $svcDir)) { New-Item -ItemType Directory -Path $svcDir -Force | Out-Null }
    Ensure-LogDir

    $extraEnv = ''
    foreach ($v in (Get-AnthropicEnvVars)) {
        $extraEnv += "Environment=$($v.Name)=$($v.Value)`n"
    }
    $nodeDir = Split-Path -Parent $nodeBin

    $content = @"
[Unit]
Description=WeChat Claude Code Bridge
After=network.target

[Service]
Type=simple
ExecStart=$nodeBin $EntryPoint start
WorkingDirectory=$ProjectDir
Restart=always
RestartSec=10
Environment=PATH=$UserHome/.local/bin:${nodeDir}:/usr/local/bin:/usr/bin:/bin
$extraEnv
StandardOutput=append:$StdoutLog
StandardError=append:$StderrLog

[Install]
WantedBy=default.target
"@
    Set-Content -Path $svcFile -Value $content -Encoding UTF8
    & systemctl --user daemon-reload 2>$null
}

function Start-LinuxSystemd {
    if (-not (Test-Path (Get-LinuxServiceFile))) {
        Install-LinuxServiceFile
    }
    if (& systemctl --user is-active --quiet $ServiceName 2>$null) {
        Write-Host "Already running"
        return
    }
    & systemctl --user start $ServiceName
    & systemctl --user enable $ServiceName 2>$null
    Write-Host "Started wechat-claude-code daemon (Linux systemd)"
}

function Stop-LinuxSystemd {
    & systemctl --user stop $ServiceName 2>$null
    & systemctl --user disable $ServiceName 2>$null
    Write-Host "Stopped wechat-claude-code daemon (Linux systemd)"
}

function Start-LinuxDirect {
    $status = Get-DaemonStatus
    if ($status.Running) {
        Write-Host "Already running (PID: $($status.Pid))"
        return
    }
    Remove-PidFile

    $nodeBin = Get-NodeBinary
    if (-not $nodeBin) { throw "Node.js not found" }
    if (-not (Test-Path $EntryPoint)) {
        throw "Entry point not found: $EntryPoint. Build the project first (npm run build)."
    }
    Ensure-LogDir

    Write-Host "Starting wechat-claude-code daemon (direct mode)..."
    $proc = Start-Process -FilePath $nodeBin `
        -ArgumentList @("`"$EntryPoint`"", 'start') `
        -WorkingDirectory $ProjectDir `
        -RedirectStandardOutput $StdoutLog `
        -RedirectStandardError $StderrLog `
        -PassThru

    # Same wait/check pattern as Start-WinDirect.
    Start-Sleep -Seconds 2
    $proc.Refresh()

    if ($proc.HasExited) {
        $exitCode = if ($null -ne $proc.ExitCode) { $proc.ExitCode } else { 'unknown' }
        throw "Process exited immediately with code $exitCode. Check logs: $StderrLog"
    }

    if (-not $proc.Id -or $proc.Id -le 0) {
        throw "Could not determine process ID. Check logs: $StderrLog"
    }

    $proc.Id | Out-File -FilePath $PidFile -Encoding ASCII -NoNewline
    Write-Host "Started (PID: $($proc.Id))"
    Write-Host "Logs: $StdoutLog"
}

function Stop-LinuxDirect {
    $info = Read-PidFile
    if (-not $info.Valid) {
        Write-Host "Not running (no PID file)"
        return
    }
    if (Test-ProcessRunning -Id $info.Pid) {
        Stop-Process -Id $info.Pid -Force -ErrorAction SilentlyContinue
        $count = 0
        while ((Test-ProcessRunning -Id $info.Pid) -and ($count -lt 10)) {
            Start-Sleep -Seconds 1
            $count++
        }
        if (Test-ProcessRunning -Id $info.Pid) {
            Stop-Process -Id $info.Pid -Force -ErrorAction SilentlyContinue
        }
        Write-Host "Stopped (PID: $($info.Pid))"
    } else {
        Write-Host "Process not running (cleaning up PID file)"
    }
    Remove-PidFile
}

function Start-Linux {
    if (Test-LinuxSystemd) {
        Start-LinuxSystemd
    } else {
        Write-Host "Note: systemd user session not available, using direct mode"
        Write-Host "To enable systemd mode, run: 'loginctl enable-linger $(whoami)'"
        Write-Host ''
        Start-LinuxDirect
    }
}

function Stop-Linux {
    if ((Test-LinuxSystemd) -and (& systemctl --user cat $ServiceName 2>$null)) {
        Stop-LinuxSystemd
    } else {
        Stop-LinuxDirect
    }
}

function Show-LinuxStatus {
    if ((Test-LinuxSystemd) -and (& systemctl --user cat $ServiceName 2>$null)) {
        if (& systemctl --user is-active --quiet $ServiceName 2>$null) {
            $pid = & systemctl --user show-property --value=MainPID $ServiceName 2>$null
            if ($pid -and $pid -ne '0') {
                Write-Host "Running (PID: $pid)"
            } else {
                Write-Host "Active"
            }
        } else {
            Write-Host "Not running"
        }
    } else {
        $status = Get-DaemonStatus
        if ($status.Running) {
            Write-Host "Running (PID: $($status.Pid), direct mode)"
        } else {
            Write-Host (Get-ReasonText $status.Reason)
        }
    }
}

function Show-LinuxLogs {
    if (Get-Command journalctl -ErrorAction SilentlyContinue) {
        if (& journalctl --user --unit="$ServiceName" --quiet 2>$null) {
            Write-Host "=== systemd journal logs (last 100 lines) ==="
            & journalctl --user --unit="$ServiceName" --no-pager -n 100
            Write-Host ''
            Write-Host '=== File logs ==='
        }
    }
    if (Test-Path $LogDir) {
        $any = $false
        foreach ($f in @('stdout.log', 'stderr.log')) {
            $path = Join-Path $LogDir $f
            if (Test-Path $path) {
                $any = $true
                Write-Host "=== $f ==="
                Get-Content $path -Tail 50
                Write-Host ''
            }
        }
        if (-not $any) { Write-Host "No logs found" }
    } else {
        Write-Host "No logs found"
    }
}

# =============================================================================
# Help
# =============================================================================

function Show-Help {
@"
Usage: daemon.ps1 {start|stop|restart|status|logs|install-service|uninstall-service|help}

Commands:
  start                Start the daemon (Windows Service if installed, otherwise background process)
  stop                 Stop the daemon
  restart              Stop, then start the daemon
  status               Show whether the daemon is running
  logs                 Tail the daemon log files
  install-service      (Windows, admin) Register as a Windows Service for persistent auto-start
  uninstall-service    (Windows, admin) Remove the Windows Service registration
  help                 Show this message

Detected platform: $Platform

Environment variables passed through to the daemon:
  ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, CLAUDE_API_KEY

Data directory: $DataDir
Logs:           $LogDir
"@
}

# =============================================================================
# Main dispatcher
# =============================================================================

switch ($Platform) {
    'Windows' {
        switch ($Command) {
            'start'              { Start-Windows }
            'stop'               { Stop-Windows }
            'restart'            { Stop-Windows; Start-Sleep -Seconds 1; Start-Windows }
            'status'             { Show-WinStatus }
            'logs'               { Show-WinLogs }
            'install-service'    { Install-WinService }
            'uninstall-service'  { Uninstall-WinService }
            'help'               { Show-Help }
            default              { Show-Help; exit 1 }
        }
    }
    'macOS' {
        switch ($Command) {
            'start'   { Start-Mac }
            'stop'    { Stop-Mac }
            'restart' { Stop-Mac; Start-Sleep -Seconds 1; Start-Mac }
            'status'  { Show-MacStatus }
            'logs'    { Show-MacLogs }
            'help'    { Show-Help }
            default   { Show-Help; exit 1 }
        }
    }
    'Linux' {
        switch ($Command) {
            'start'   { Start-Linux }
            'stop'    { Stop-Linux }
            'restart' { Stop-Linux; Start-Sleep -Seconds 1; Start-Linux }
            'status'  { Show-LinuxStatus }
            'logs'    { Show-LinuxLogs }
            'help'    { Show-Help }
            default   { Show-Help; exit 1 }
        }
    }
    default {
        Write-Host "Error: Unsupported platform '$Platform'"
        Write-Host "Supported: Windows, macOS, Linux"
        exit 1
    }
}