<#
.SYNOPSIS
  Stops the rsh bridge and its cloudflared connector.
#>
[CmdletBinding()]
param([switch]$KeepTunnel)

$root = Split-Path -Parent $PSScriptRoot
$lowerRoot = $root.ToLowerInvariant()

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

# The supervisor runs server.js and (unless started with -NoTunnel) the
# cloudflared connector; /T takes the whole tree down with it.
Stop-Tracked (Join-Path $root 'run\supervisor.pid') 'bridge'

# also catch a server.js started by hand from this folder (no supervisor pid)
$serverPath = (Join-Path $root 'server\server.js').ToLowerInvariant()
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($serverPath) } |
  ForEach-Object { & taskkill /PID $_.ProcessId /T /F | Out-Null; Write-Host "bridge : stopped stray server.js (pid $($_.ProcessId))" }

if (-not $KeepTunnel) {
  # a connector started by an older version from this folder, or one that
  # outlived its supervisor: both run with this folder's tunnel token file
  $tokenPath = (Join-Path $root 'config\tunnel-token.txt').ToLowerInvariant()
  Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" |
    Where-Object { $_.CommandLine -and ($_.CommandLine.ToLowerInvariant().Contains($tokenPath) -or $_.CommandLine.ToLowerInvariant().Contains($lowerRoot)) } |
    ForEach-Object { & taskkill /PID $_.ProcessId /T /F | Out-Null; Write-Host "cloudflared : stopped stray connector (pid $($_.ProcessId))" }
  Remove-Item (Join-Path $root 'run\cloudflared.pid') -ErrorAction SilentlyContinue
}
