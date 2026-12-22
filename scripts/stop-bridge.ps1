<#
.SYNOPSIS
  Stops the rsh bridge and its cloudflared connector.
#>
[CmdletBinding()]
param([switch]$KeepTunnel)

$root = Split-Path -Parent $PSScriptRoot

function Stop-Tracked([string]$file, [string]$label) {
  if (-not (Test-Path $file)) { Write-Host "$label : not tracked"; return }
  $procId = (Get-Content $file | Select-Object -First 1)
  $p = Get-Process -Id ([int]$procId) -ErrorAction SilentlyContinue
  if ($p) {
    & taskkill /PID $procId /T /F | Out-Null
    Write-Host "$label : stopped (pid $procId)"
  } else {
    Write-Host "$label : not running"
  }
  Remove-Item $file -ErrorAction SilentlyContinue
}

Stop-Tracked (Join-Path $root 'run\supervisor.pid') 'bridge'
# also catch a server.js running without a supervisor
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*Remote-Shell*server\server.js*' -or $_.CommandLine -like '*Remote-Shell*server\\server.js*' } |
  ForEach-Object { & taskkill /PID $_.ProcessId /T /F | Out-Null; Write-Host "bridge : stopped stray server.js (pid $($_.ProcessId))" }

if (-not $KeepTunnel) {
  Stop-Tracked (Join-Path $root 'run\cloudflared.pid') 'cloudflared'
}
