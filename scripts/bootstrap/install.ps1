# agentproto one-line bootstrap for Windows 10/11 (PowerShell 5.1+).
#
#   irm https://raw.githubusercontent.com/agentproto/ts/main/scripts/bootstrap/install.ps1 | iex
#
# Safe to run twice: every step is idempotent and an existing valid Node is
# never reinstalled or downgraded. Every failure prints why + the manual
# command to run, never a bare exit.

$ErrorActionPreference = "Stop"

$MinNodeMajor = 22
$MinNodeMinor = 19

# npm and agentproto are ALWAYS invoked through their .cmd shims (never the
# bare name): on Windows PowerShell a bare `npm` / `agentproto` resolves to the
# .ps1 shim first, which a Restricted or AllSigned ExecutionPolicy refuses to
# run ("running scripts is disabled on this system"). The .cmd shims are batch
# files and need no script policy, so the whole script works even when the
# policy cannot be changed (group policy), with no special-casing further down.
$NpmCmd = "npm.cmd"
$CliCmd = "agentproto.cmd"

function Info($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "!!  $msg" -ForegroundColor Yellow }
function Die($why, $fix) {
  Warn $why
  Write-Host ""
  Write-Host "Fix it by hand, then re-run this script:" -ForegroundColor Yellow
  Write-Host "  $fix" -ForegroundColor Yellow
  exit 1
}

# --- 0. ExecutionPolicy ------------------------------------------------------
$EffectivePolicy = Get-ExecutionPolicy
$PolicyBlocksScripts = $EffectivePolicy -in "Restricted", "AllSigned"
if ($PolicyBlocksScripts) {
  Warn "PowerShell ExecutionPolicy is ${EffectivePolicy}. Use agentproto.cmd <command>."
}

function Refresh-SessionPath {
  $paths = [Environment]::GetEnvironmentVariable("Path", "Machine"),
    [Environment]::GetEnvironmentVariable("Path", "User"), $env:Path
  $env:Path = (($paths -join ";" -split ";") | Where-Object { $_ } | Select-Object -Unique) -join ";"
}

# --- 1. Windows 10/11 check ---------------------------------------------------
$caption = (Get-CimInstance Win32_OperatingSystem).Caption
if ($caption -notmatch "Windows (1[01]|Server)") {
  Die "Unsupported OS: $caption (this script targets Windows 10/11 and Windows Server)." "Install Node 22 LTS from https://nodejs.org/ and then: npm i -g @agentproto/cli"
}
Info "Windows detected: $caption"

# --- 2. Node ------------------------------------------------------------------
function NodeVersion {
  try { return (node -v 2>$null) } catch { return $null }
}

function NodeVersionOk {
  $v = NodeVersion
  if (-not $v) { return $false }
  $v = $v.TrimStart("v")
  $parts = $v.Split(".")
  if ([int]$parts[0] -gt $MinNodeMajor) { return $true }
  if ([int]$parts[0] -lt $MinNodeMajor) { return $false }
  return [int]$parts[1] -ge $MinNodeMinor
}

function InstallLtsNode {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    Info "Installing the Node.js LTS package via winget"
    winget install --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    if ($LASTEXITCODE -ne 0) {
      Die "winget failed to install OpenJS.NodeJS.LTS (exit $LASTEXITCODE)." "Download Node 22 LTS from https://nodejs.org/, install it, open a NEW PowerShell window, then re-run this script."
    }
  }
  else {
    Die "Node >= $MinNodeMajor.$MinNodeMinor is required but not installed, and winget is not available." "Download Node 22 LTS from https://nodejs.org/, install it, open a NEW PowerShell window, then re-run this script."
  }
  Refresh-SessionPath
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Die "Node.js install did not put node on PATH." "Open a NEW PowerShell window (PATH refresh), then re-run this script."
  }
}


if (NodeVersionOk) {
  Info "Node $(NodeVersion) already installed - keeping it (nothing to do)"
}
elseif (NodeVersion) {
  Info "Node $(NodeVersion) is too old (need >= $MinNodeMajor.$MinNodeMinor) - installing the Node.js LTS package"
  InstallLtsNode
}
else {
  Info "Node not found - installing the Node.js LTS package"
  InstallLtsNode
}

if (-not (NodeVersionOk)) {
  Die "Node $(NodeVersion) does not meet the minimum version." "Install a supported Node.js LTS release and open a new PowerShell window."
}
Info "Node $(NodeVersion) ready"

# --- 3. CLI -------------------------------------------------------------------
Info "Installing @agentproto/cli globally"
$NpmCmd = (Get-Command $NpmCmd -CommandType Application | Select-Object -First 1).Source
# --allow-scripts=node-pty is best effort: node-pty (an OPTIONAL dependency of
# @agentproto/cli) only powers PTY terminal sessions, and npm 11 gates its
# build script. The flag lets it build when it can; if it cannot, the install
# still succeeds and `agentproto doctor` reports terminal sessions as
# unavailable (agent sessions are unaffected). Older npm accepts and ignores it.
& $NpmCmd i -g --allow-scripts=node-pty @agentproto/cli
if ($LASTEXITCODE -ne 0) {
  Die "npm i -g @agentproto/cli failed (exit $LASTEXITCODE)." "Run it by hand to see the full npm error: npm.cmd i -g @agentproto/cli"
}
Refresh-SessionPath
$prefix = (& $NpmCmd prefix -g | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $prefix) {
  Die "Could not locate the npm global prefix." "Run npm.cmd prefix -g to check your npm configuration."
}
$env:Path = "$prefix;$env:Path"
$nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source.Replace("%", "%%")
$shimPath = Join-Path $prefix $CliCmd
$entry = Join-Path $prefix "node_modules\@agentproto\cli\dist\cli.mjs"
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) {
  Die "The installed CLI entry point is missing." "Reinstall with npm.cmd i -g @agentproto/cli."
}
$shim = '@echo off',
  'setlocal',
  ('set "NODE_EXE={0}"' -f $nodePath),
  'if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"',
  '"%NODE_EXE%" "%~dp0node_modules\@agentproto\cli\dist\cli.mjs" %*'
$encoding = if ([Console]::OutputEncoding.CodePage -eq 65001) {
  [Text.UTF8Encoding]::new($false)
} else {
  [Console]::OutputEncoding
}
[IO.File]::WriteAllLines($shimPath, $shim, $encoding)
if (-not (Get-Command $CliCmd -ErrorAction SilentlyContinue)) {
  Die "The agentproto binary is not on PATH after install." "Open a NEW PowerShell window, or check your npm global bin dir (npm config get prefix), then re-run this script."
}
& $CliCmd --version
if ($LASTEXITCODE -ne 0) {
  Die "agentproto --version failed after install." "Reinstall by hand: npm.cmd i -g @agentproto/cli"
}

# --- 4. pnpm native builds ----------------------------------------------------
Info "Note: if you later develop in the agentproto monorepo itself, the first pnpm install asks to approve native builds (node-pty). Approve when prompted - this only affects repo development, not the CLI you just installed."

# --- 5. Adapters --------------------------------------------------------------
Info "Available agent harnesses/adapters - none are auto-installed; pick your own:"
try {
  & $CliCmd adapters list
}
catch {
  Write-Host "    (could not list adapters - see: agentproto adapters list)"
}
Write-Host "    Example: agentproto install opencode   # installs the agentproto adapter for opencode"
Write-Host "    The opencode CLI itself is separate: npm i -g @opencode/cli"
Write-Host "    Install adapters from THIS SAME PowerShell window the daemon is about to inherit (the daemon PATH is captured at launch)."

# --- 6. Daemon ----------------------------------------------------------------
# The CLI's `agentproto daemon install` registers a per-user scheduled task
# (schtasks, no admin) that keeps the daemon alive across logons. Newer CLI
# builds have it; fall back to the open-window serve workaround when they don't.
$daemonOk = $false
try {
  $doctor = @(& $CliCmd doctor --only daemon --json 2>&1) -join "`n"
  if ($LASTEXITCODE -eq 0) {
    $health = ($doctor | ConvertFrom-Json).steps.checks | Where-Object { $_.id -eq "daemon.health" }
    $daemonOk = $health.status -eq "ok"
  }
}
catch {
  $daemonOk = $false
}
if ($daemonOk) {
  Info "Daemon already healthy"
}
else {
  Info "Registering the daemon to start at sign-in (agentproto daemon install)"
  & $CliCmd daemon install
  if ($LASTEXITCODE -eq 0) {
    Info "Daemon configured to start at sign-in"
  }
  else {
    Warn "daemon install failed (exit $LASTEXITCODE) - older CLI or ALREADY a daemon running? Falling back to a detached serve window."
    Info "(no Windows service support on this CLI - that window must stay open; closing it stops the daemon)"
    # The new window inherits the same policy: use the .cmd shim there too.
    Start-Process powershell -ArgumentList '-NoExit', '-Command', "$CliCmd serve" -WindowStyle Minimized
    Start-Sleep -Seconds 3
  }
}

# --- 7. Doctor ----------------------------------------------------------------
Write-Host ""
Write-Host "Doctor summary" -ForegroundColor White
& {
  $ErrorActionPreference = "Continue"
  & $CliCmd doctor
}

# --- 8. Next step -------------------------------------------------------------
Write-Host ""
Write-Host "Done. Next step:" -ForegroundColor White
if ($PolicyBlocksScripts) {
  Write-Host "  agentproto.cmd setup" -ForegroundColor White
}
else {
  Write-Host "  agentproto setup" -ForegroundColor White
}
