#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'worker.ps1')

function Assert-Equal($Actual, $Expected, [string]$Case) {
    if ($Actual -cne $Expected) { throw "$Case failed: expected '$Expected', got '$Actual'." }
}

function Make-Ticket($Fields) {
    $payload = [Text.Encoding]::UTF8.GetBytes(($Fields | ConvertTo-Json -Compress))
    $signature = $rsa.SignData($payload, 'SHA256')
    return ([Convert]::ToBase64String($payload) + '.' + [Convert]::ToBase64String($signature))
}

$root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory((Join-Path $root 'results')) | Out-Null
$rsa = New-Object Security.Cryptography.RSACryptoServiceProvider(2048)
try {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $package = @{ id = 'Test.Package'; operation = 'install'; version = '1.2.3'; architecture = 'X64'; installerType = 'Msi' }
    $policy = @{
        publicKey = $rsa.ToXmlString($false); keyId = ('b' * 64); packages = @($package)
        audience = ('a' * 32); machine = 'pc'; agentSid = 'S-1-5-21-1-2-3-1001'
    }
    $fields = $package.Clone()
    $fields += @{
        v = 1; source = 'winget'; machine = $policy.machine; agentSid = $policy.agentSid;
        audience = $policy.audience; keyId = $policy.keyId; approval = ('apr_' + ('a' * 20))
        issued = $now; expires = ($now + 300)
    }
    $envelope = Make-Ticket $fields
    $noRun = { throw 'The worker invoked the package module for a refused ticket.' }
    Assert-Equal (Invoke-SudoSlot 'bogus' $root $policy $noRun $now) 'refused' 'unsigned request'
    $parts = $envelope.Split('.')
    $modified = $fields.Clone()
    $modified.id = 'Test.Other'
    $substitution = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($modified | ConvertTo-Json -Compress))) + '.' + $parts[1]
    Assert-Equal (Invoke-SudoSlot $substitution $root $policy $noRun $now) 'refused' 'package substitution'
    Assert-Equal (Invoke-SudoSlot (Make-Ticket $modified) $root $policy $noRun $now) 'refused' 'signed but disallowed package'
    $modified = $fields.Clone()
    $modified.audience = 'c' * 32
    Assert-Equal (Invoke-SudoSlot (Make-Ticket $modified) $root $policy $noRun $now) 'refused' 'wrong audience'
    $modified = $fields.Clone()
    $modified.expires += 1
    Assert-Equal (Invoke-SudoSlot (Make-Ticket $modified) $root $policy $noRun $now) 'refused' 'oversized lifetime'
    Assert-Equal (Invoke-SudoSlot $envelope $root $policy $noRun ($now + 300)) 'refused' 'expired request'
    $install = {
        param($opts)
        Assert-Equal $opts.Id 'Test.Package' 'fixed package ID'
        Assert-Equal $opts.Version '1.2.3' 'fixed version'
        Assert-Equal $opts.Scope 'System' 'machine scope'
        Assert-Equal $opts.Source 'winget' 'fixed source'
        Assert-Equal $opts.SkipDependencies $true 'no dependencies'
        [pscustomobject]@{ Status = 'Ok' }
    }
    $runWithWrongVersion = {
        param($ticket)
        Invoke-SudoPackage $ticket $install $noRun {
            [pscustomobject]@{ Id = 'Test.Package'; InstalledVersion = '1.2.2' }
        }
    }
    Assert-Equal (Invoke-SudoSlot $envelope $root $policy $runWithWrongVersion $now) 'failed' 'false success'
    Assert-Equal (Invoke-SudoSlot $envelope $root $policy $noRun $now) 'replay' 'spent approval'

    $fields.approval = 'apr_' + ('b' * 20)
    $success = Make-Ticket $fields
    $runWithConfirmedVersion = {
        param($ticket)
        Invoke-SudoPackage $ticket $install $noRun {
            [pscustomobject]@{ Id = 'Test.Package'; InstalledVersion = '1.2.3' }
        }
    }
    Assert-Equal (Invoke-SudoSlot $success $root $policy $runWithConfirmedVersion $now) 'succeeded' 'confirmed success'
    $receipt = Get-Content -LiteralPath (Join-Path $root ('results\' + $fields.approval + '.json')) -Raw | ConvertFrom-Json
    Assert-Equal $receipt.state 'succeeded' 'completion receipt'
    $audit = @(Get-Content -LiteralPath (Join-Path $root 'audit.jsonl'))
    Assert-Equal $audit.Count 4 'start and completion audit records'
} finally {
    $rsa.Dispose()
    Remove-Item -LiteralPath $root -Recurse -Force
}
