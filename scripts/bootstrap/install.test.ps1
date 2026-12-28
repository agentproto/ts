# Tests for install.ps1 on a real Windows PowerShell 5.1 (CI: windows-latest).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/bootstrap/install.test.ps1
#
# install.ps1 is run the way users run it (`irm ... | iex`, i.e. read as text
# and piped to Invoke-Expression, which works under any policy) in a child
# PowerShell with a Process-scope ExecutionPolicy of Restricted. A fake
# npm.cmd provides the sandbox prefix. The installer writes agentproto.cmd
# there and the shim runs a fixture through the real Node executable.
# The .ps1 shims record any accidental execution. No network or npm install.


$ErrorActionPreference = "Continue"
$Installer = Join-Path $PSScriptRoot "install.ps1"
$Sandbox = Join-Path ([IO.Path]::GetTempPath()) ("agentproto-install-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Sandbox | Out-Null
$Log = Join-Path $Sandbox "calls.log"
$Marker = Join-Path $Sandbox "ps1-shim-ran"
$env:FAKE_LOG = $Log
$env:FAKE_PREFIX = $Sandbox
$env:FAKE_MARKER = $Marker
$env:PATH = "$Sandbox;$env:PATH"

# `>>"%FAKE_LOG%" echo ...` keeps the redirection before the text so a trailing
# digit in the args can never be parsed as a file-descriptor redirect.
Set-Content -Path (Join-Path $Sandbox "npm.cmd") -Encoding ASCII -Value @'
@echo off
>>"%FAKE_LOG%" echo npm %*
if "%1"=="prefix" echo %FAKE_PREFIX%
exit /b 0
'@
$dist = Join-Path $Sandbox "node_modules\@agentproto\cli\dist"
New-Item -ItemType Directory -Path $dist -Force | Out-Null
Set-Content -Path (Join-Path $dist "cli.mjs") -Encoding ASCII -Value @'
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_LOG, 'agentproto ' + args.join(' ') + '\n')
if (args[0] === '--version') console.log('0.0.0-fake')
if (args[0] === 'daemon') console.log('registered a Startup-folder launcher')
'@
foreach ($name in "npm", "agentproto") {
  Set-Content -Path (Join-Path $Sandbox "$name.ps1") -Encoding ASCII -Value 'Set-Content -Path $env:FAKE_MARKER -Value ran'
}

function Run-Installer($policy) {
  Remove-Item $Log, $Marker -ErrorAction SilentlyContinue
  $cmd = "Get-Content -Raw -LiteralPath '$Installer' | Invoke-Expression"
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy $policy -Command $cmd 2>&1 | Out-String
  return @{ Out = $out; Code = $LASTEXITCODE }
}

$script:n = 0
$script:failed = 0
function Check($ok, $name, $detail) {
  $script:n++
  if ($ok) { Write-Host "ok $($script:n) - $name" }
  else {
    $script:failed++
    Write-Host "not ok $($script:n) - $name"
    if ($detail) { Write-Host ($detail -replace "(?m)^", "    # ") }
  }
}

try {
  $r = Run-Installer "Restricted"
  $calls = if (Test-Path $Log) { Get-Content $Log -Raw } else { "" }
  Check ($r.Code -eq 0) "Restricted: installer exits 0" $r.Out
  Check ($calls -match "(?m)^npm i -g --allow-scripts=node-pty @agentproto/cli") "Restricted: npm install allow-lists node-pty" $calls
  Check ($calls -match "(?m)^agentproto --version") "Restricted: agentproto invoked via agentproto.cmd" $calls
  Check (-not (Test-Path $Marker)) "Restricted: no .ps1 shim was executed" $r.Out
  Check ($r.Out -match "ExecutionPolicy is Restricted") "Restricted: warns about the effective policy" $r.Out
  Check ($r.Out -match "agentproto\.cmd setup") "Restricted: next step uses agentproto.cmd" $r.Out
  Check ($r.Out.IndexOf("ExecutionPolicy is Restricted") -ge 0 -and
    $r.Out.IndexOf("ExecutionPolicy is Restricted") -lt $r.Out.IndexOf("Installing @agentproto/cli")) "Restricted: warns before installing" $r.Out
  Check ($r.Out -match "registered a Startup-folder launcher" -and $r.Out -notmatch "installed as a scheduled task") "Reports Startup registration accurately" $r.Out

  $oldPath = $env:Path
  try {
    $env:Path = "$env:SystemRoot\System32"
    $version = & (Join-Path $Sandbox "agentproto.cmd") --version
    Check ($LASTEXITCODE -eq 0 -and $version -eq "0.0.0-fake") "The installed shim runs without Node on PATH" $version
  }
  finally { $env:Path = $oldPath }

  $r = Run-Installer "Bypass"
  Check ($r.Code -eq 0) "Bypass: installer exits 0" $r.Out
  Check ($r.Out -notmatch "ExecutionPolicy is") "Bypass: no policy warning" $r.Out
  Check ($r.Out -match "agentproto setup" -and $r.Out -notmatch "agentproto\.cmd setup") "Bypass: next step is plain agentproto setup" $r.Out

  # Node floor: 22.19 is the minimum; 22.18 must be refused, 22.19 accepted.
  $oldNodeDir = Join-Path $Sandbox "node-22-18"
  New-Item -ItemType Directory -Path $oldNodeDir -Force | Out-Null
  Set-Content -Path (Join-Path $oldNodeDir "node.cmd") -Encoding ASCII -Value @'
@echo off
if "%1"=="-v" echo v22.18.0
exit /b 0
'@
  Set-Content -Path (Join-Path $oldNodeDir "winget.cmd") -Encoding ASCII -Value @'
@echo off
exit /b 1
'@
  $basePath = $env:Path
  try {
    $env:Path = "$oldNodeDir;$basePath"
    $r = Run-Installer "Restricted"
    Check ($r.Code -ne 0) "Node 22.18: installer refuses below the 22.19 floor" $r.Out
    Check ($r.Out -match "too old \(need >= 22\.19\)") "Node 22.18: reported as too old for 22.19" $r.Out
  }
  finally { $env:Path = $basePath }

  $floorNodeDir = Join-Path $Sandbox "node-22-19"
  New-Item -ItemType Directory -Path $floorNodeDir -Force | Out-Null
  Set-Content -Path (Join-Path $floorNodeDir "node.cmd") -Encoding ASCII -Value @'
@echo off
if "%1"=="-v" echo v22.19.0
exit /b 0
'@
  try {
    $env:Path = "$floorNodeDir;$basePath"
    $r = Run-Installer "Restricted"
    Check ($r.Code -eq 0) "Node 22.19: accepted at the exact floor" $r.Out
    Check ($r.Out -match "Node v22\.19\.0 already installed - keeping it") "Node 22.19: kept without download" $r.Out
  }
  finally { $env:Path = $basePath }
}
finally {
  Remove-Item -Recurse -Force $Sandbox -ErrorAction SilentlyContinue
}

Write-Host "1..$($script:n)"
if ($script:failed -gt 0) { exit 1 }
exit 0
