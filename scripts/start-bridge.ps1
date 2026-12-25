<#
.SYNOPSIS
  Starts the rsh remote-shell bridge (and its Cloudflare tunnel connector).

.DESCRIPTION
  1. makes sure config/security_token.txt exists (creates one if missing)
  2. makes sure config/tunnel-token.txt exists (fetched through the Cloudflare API)
  3. starts server/supervisor.js detached (it keeps server/server.js alive and,
     unless -NoTunnel, the cloudflared connector too - restarting either when
     it exits, so a boot before the network is ready does not leave the
     endpoint dead)

  Processes are created through Win32_Process.Create, so they survive this
  console and do not hold its handles. Everything writes to logs\.
  Safe to run repeatedly: anything already running is left alone.
#>
[CmdletBinding()]
param([switch]$NoTunnel)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
New-Item -ItemType Directory -Force -Path (Join-Path $root 'run'), (Join-Path $root 'logs'), (Join-Path $root 'config') | Out-Null

function Test-Tracked([string]$file) {
  if (-not (Test-Path $file)) { return $null }
  $tracked = Get-Content $file -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $tracked) { return $null }
  $proc = Get-Process -Id ([int]$tracked) -ErrorAction SilentlyContinue
  if ($proc) { return $proc }
  return $null
}

function Start-Detached([string]$commandLine, [string]$label) {
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $commandLine
    CurrentDirectory = $root
  }
  if ($res.ReturnValue -ne 0) { throw "$label : Win32_Process.Create failed (code $($res.ReturnValue))" }
  return [int]$res.ProcessId
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node.exe not found on PATH' }

# --- security token ---------------------------------------------------------
$tokenFile = Join-Path $root 'config\security_token.txt'
if (-not (Test-Path $tokenFile) -or -not ((Get-Content $tokenFile -Raw).Trim())) {
  & $node (Join-Path $root 'scripts\gen-token.js') | Out-Null
  Write-Host "Created a security token: $tokenFile"
}

# --- tunnel token (the supervisor starts the connector) ---------------------
$tunnelTokenFile = Join-Path $root 'config\tunnel-token.txt'
if (-not $NoTunnel) {
  $haveToken = $false
  if (Test-Path $tunnelTokenFile) {
    $haveToken = [bool]([string](Get-Content $tunnelTokenFile -Raw -ErrorAction SilentlyContinue)).Trim()
  }
  if (-not $haveToken) {
    & $node (Join-Path $root 'scripts\fetch-tunnel-token.js')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tunnelTokenFile)) {
      throw "no tunnel token: set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (see README) or paste the tunnel token into $tunnelTokenFile"
    }
  }
}

# --- bridge + tunnel (supervisor -> server.js, cloudflared) ------------------
$supPidFile = Join-Path $root 'run\supervisor.pid'
if (Test-Tracked $supPidFile) {
  Write-Host "bridge : already running (supervisor pid $(Get-Content $supPidFile | Select-Object -First 1))"
  if (-not $NoTunnel) {
    $cfPidFile = Join-Path $root 'run\cloudflared.pid'
    if (Test-Tracked $cfPidFile) {
      Write-Host "tunnel : already running (pid $(Get-Content $cfPidFile | Select-Object -First 1))"
    } else {
      Write-Host 'tunnel : not running yet - the supervisor brings it up (it retries on its own)'
    }
  }
} else {
  $log = Join-Path $root 'logs\supervisor.log'
  $supArgs = if ($NoTunnel) { ' --no-tunnel' } else { '' }
  $cmd = "cmd.exe /c `"`"$node`" `"$(Join-Path $root 'server\supervisor.js')`"$supArgs >> `"$log`" 2>&1`""
  $cmdPid = Start-Detached $cmd 'bridge'
  Start-Sleep -Seconds 2
  $sup = Get-Content $supPidFile -ErrorAction SilentlyContinue | Select-Object -First 1
  Write-Host "bridge : started (supervisor pid $sup, launcher pid $cmdPid)"
  if (-not $NoTunnel) {
    $cf = Get-Content (Join-Path $root 'run\cloudflared.pid') -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cf) { Write-Host "tunnel : connector started (pid $cf, supervised)" }
    else { Write-Host 'tunnel : connector starting (supervised; retries while DNS/network is not ready)' }
  }
}

Write-Host ''
if ($env:RSH_HOSTNAME) { Write-Host "endpoint : wss://$($env:RSH_HOSTNAME)" }
else { Write-Host 'endpoint : your Cloudflare hostname (phone: rsh -u wss://<host>)' }
$port = if ($env:RSH_PORT) { $env:RSH_PORT } else { '8690' }
Write-Host "local    : ws://127.0.0.1:$port"
Write-Host "log      : $(Join-Path $root 'logs\bridge.log')"
Write-Host "token    : $(Join-Path $root 'config\security_token.txt')"
