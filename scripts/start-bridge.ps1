<#
.SYNOPSIS
  Starts the rsh remote-shell bridge (and its Cloudflare tunnel connector).

.DESCRIPTION
  1. makes sure config/security_token.txt exists (creates one if missing)
  2. makes sure config/tunnel-token.txt exists (fetched through the Cloudflare API)
  3. starts server/supervisor.js detached (it keeps server/server.js alive)
  4. starts a cloudflared connector for the tunnel detached

  Processes are created through Win32_Process.Create, so they survive this
  console and do not hold its handles. Both write to logs\.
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

# --- bridge (supervisor -> server) ------------------------------------------
$supPidFile = Join-Path $root 'run\supervisor.pid'
if (Test-Tracked $supPidFile) {
  Write-Host "bridge : already running (supervisor pid $(Get-Content $supPidFile | Select-Object -First 1))"
} else {
  $log = Join-Path $root 'logs\supervisor.log'
  $cmd = "cmd.exe /c `"`"$node`" `"$(Join-Path $root 'server\supervisor.js')`" >> `"$log`" 2>&1`""
  $cmdPid = Start-Detached $cmd 'bridge'
  Start-Sleep -Seconds 2
  $sup = Get-Content $supPidFile -ErrorAction SilentlyContinue | Select-Object -First 1
  Write-Host "bridge : started (supervisor pid $sup, launcher pid $cmdPid)"
}

# --- tunnel -----------------------------------------------------------------
if (-not $NoTunnel) {
  $tunnelTokenFile = Join-Path $root 'config\tunnel-token.txt'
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
  $cfPidFile = Join-Path $root 'run\cloudflared.pid'
  if (Test-Tracked $cfPidFile) {
    Write-Host "tunnel : already running (pid $(Get-Content $cfPidFile | Select-Object -First 1))"
  } else {
    $cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
    if (-not $cloudflared) { $cloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe' }
    if (-not (Test-Path $cloudflared)) { throw "cloudflared not found ($cloudflared)" }
    $log = Join-Path $root 'logs\cloudflared.log'
    $cmd = "cmd.exe /c `"`"$cloudflared`" tunnel --no-autoupdate run --token-file `"$tunnelTokenFile`" >> `"$log`" 2>&1`""
    $cfPid = Start-Detached $cmd 'cloudflared'
    Set-Content -Path $cfPidFile -Value $cfPid
    Write-Host "tunnel : connector started (launcher pid $cfPid)"
  }
}

Write-Host ''
if ($env:RSH_HOSTNAME) { Write-Host "endpoint : wss://$($env:RSH_HOSTNAME)" }
else { Write-Host 'endpoint : your Cloudflare hostname (phone: rsh -u wss://<host>)' }
$port = if ($env:RSH_PORT) { $env:RSH_PORT } else { '8690' }
Write-Host "local    : ws://127.0.0.1:$port"
Write-Host "log      : $(Join-Path $root 'logs\bridge.log')"
Write-Host "token    : $(Join-Path $root 'config\security_token.txt')"
