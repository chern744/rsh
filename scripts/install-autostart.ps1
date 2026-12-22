<#
.SYNOPSIS
  Registers the scheduled task that brings the rsh bridge up at logon.

.DESCRIPTION
  Task "start-rsh" runs scripts\start-bridge.ps1 hidden at every logon of the
  current user. The bridge itself is supervised (server/supervisor.js), so a
  crash is recovered without the task. Remove with:  Unregister-ScheduledTask start-rsh
#>
[CmdletBinding()]
param([switch]$Uninstall)

$root = Split-Path -Parent $PSScriptRoot
$taskName = 'start-rsh'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "removed scheduled task $taskName"
  exit 0
}

$script = Join-Path $root 'scripts\start-bridge.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Description 'rsh remote shell bridge (wss://rsh.proksycloud.stream)' -Force | Out-Null
Write-Host "registered scheduled task '$taskName' (at logon, user $env:USERNAME)"
Write-Host 'start it now with:  Start-ScheduledTask start-rsh'
