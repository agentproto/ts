#Requires -Version 5.1
#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [string]$PolicyFile,
    [string]$WorkerFile = (Join-Path $PSScriptRoot 'worker.ps1'),
    [string]$PublisherThumbprint,
    [version]$ModuleVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'Use 64-bit Windows PowerShell.'
}
$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'AgentprotoSudo'
$task = 'AgentprotoSudo'
$systemSid = 'S-1-5-18'
$adminSid = 'S-1-5-32-544'
$utf8 = New-Object Text.UTF8Encoding($false)

function Stop-SudoTask {
    $existing = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
    if ($null -eq $existing) { return }
    Disable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null
    if ($existing.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $task -TaskPath '\'
        $deadline = (Get-Date).AddSeconds(30)
        while ((Get-ScheduledTask -TaskName $task -TaskPath '\').State -eq 'Running') {
            if ((Get-Date) -ge $deadline) { throw 'The broker task is still running.' }
            Start-Sleep -Milliseconds 250
        }
    }
    Unregister-ScheduledTask -TaskName $task -TaskPath '\' -Confirm:$false
}

function New-SudoAcl {
    param([string]$Reader = '')
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($adminSid))
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($adminSid, $systemSid, $Reader)) {
        if (-not $sid) { continue }
        $rights = if ($sid -eq $Reader) { 'ReadAndExecute' } else { 'FullControl' }
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), $rights,
            'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    return $acl
}

function Assert-InstallDirectory {
    $item = Get-Item -LiteralPath $root -Force
    $acl = Get-Acl -LiteralPath $root
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not $acl.AreAccessRulesProtected -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($adminSid, $systemSid)) {
        throw 'Unexpected existing sudo broker directory.'
    }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($adminSid, $systemSid)) {
            throw 'Unexpected sudo broker ACL.'
        }
    }
}

if ($Uninstall) {
    Stop-SudoTask
    if (Test-Path -LiteralPath $root) {
        Assert-InstallDirectory
        [IO.File]::Delete((Join-Path $root 'policy.json'))
        [IO.File]::Delete((Join-Path $root 'worker.ps1'))
    }
    return
}

if (-not $PolicyFile -or -not $ModuleVersion -or $PublisherThumbprint -notmatch '^[0-9A-Fa-f]{40}\z') {
    throw 'Supply PolicyFile, ModuleVersion and the trusted PublisherThumbprint.'
}
foreach ($path in @($PSCommandPath, $WorkerFile)) {
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $PublisherThumbprint) {
        throw 'The sudo installer and worker require a trusted release signature.'
    }
}

$policy = Get-Content -LiteralPath $PolicyFile -Raw | ConvertFrom-Json
if ($policy.agentSid -cnotmatch '^S-1-5-21(?:-[0-9]{1,10}){4}\z' -or
    $policy.machine -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\z' -or $policy.machine -eq 'local' -or
    $policy.audience -cnotmatch '^[a-f0-9]{32}\z' -or $policy.keyId -cnotmatch '^[a-f0-9]{64}\z' -or
    @($policy.packages).Count -eq 0 -or @($policy.packages).Count -gt 500) { throw 'Invalid broker policy.' }

$rsa = New-Object Security.Cryptography.RSACryptoServiceProvider
try {
    $rsa.FromXmlString($policy.publicKey)
    if (-not $rsa.PublicOnly -or $rsa.KeySize -lt 2048) { throw 'Supply an RSA public key of at least 2048 bits.' }
} finally { $rsa.Dispose() }

$module = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) "WindowsPowerShell\Modules\Microsoft.WinGet.Client\$ModuleVersion\Microsoft.WinGet.Client.psd1"
if (-not (Test-Path -LiteralPath $module -PathType Leaf)) { throw 'Install the reviewed AllUsers WinGet module first.' }
$worker = Join-Path $root 'worker.ps1'
if (-not (Test-Path -LiteralPath $root)) { [IO.Directory]::CreateDirectory($root, (New-SudoAcl)) | Out-Null }
Assert-InstallDirectory
Stop-SudoTask

$results = Join-Path $root 'results'
if (Test-Path -LiteralPath $results) {
    $resultItem = Get-Item -LiteralPath $results -Force
    if (-not $resultItem.PSIsContainer -or ($resultItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected results directory.'
    }
    # Rebuild the projection ACL on every install. Claims and audit stay private.
    Remove-Item -LiteralPath $results -Recurse -Force
}
[IO.Directory]::CreateDirectory($results, (New-SudoAcl $policy.agentSid)) | Out-Null
if (-not [Diagnostics.EventLog]::SourceExists('AgentprotoSudo')) {
    New-EventLog -LogName Application -Source AgentprotoSudo
}
[IO.File]::Copy((Get-Item -LiteralPath $WorkerFile).FullName, $worker, $true)
$staged = Get-AuthenticodeSignature -LiteralPath $worker
if ($staged.Status -ne 'Valid' -or $staged.SignerCertificate.Thumbprint -ne $PublisherThumbprint) {
    throw 'Staged worker signature does not match the trusted release.'
}
$policy | Add-Member -NotePropertyName module -NotePropertyValue $module -Force
[IO.File]::WriteAllText((Join-Path $root 'policy.json'), ($policy | ConvertTo-Json -Depth 6), $utf8)
$engine = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $engine -Argument ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy AllSigned -File "' + $worker + '"') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $systemSid -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $task -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
