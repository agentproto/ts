#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-SudoTicket {
    param([string]$Envelope, $Policy, [long]$Now)

    if ($Envelope.Length -gt 8192 -or $Envelope -cnotmatch '^[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]+={0,2}\z') { return }
    $parts = $Envelope.Split('.')
    $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider
    try {
        $rsa.FromXmlString($Policy.publicKey)
        if (-not $rsa.PublicOnly -or $rsa.KeySize -lt 2048) { return }
        $bytes = [Convert]::FromBase64String($parts[0])
        if (-not $rsa.VerifyData($bytes, 'SHA256', [Convert]::FromBase64String($parts[1]))) { return }
        $utf8 = New-Object Text.UTF8Encoding($false, $true)
        $ticket = $utf8.GetString($bytes) | ConvertFrom-Json
        if ($ticket -isnot [PSCustomObject]) { return }
        $fields = @('v','operation','id','source','version','machine','audience','agentSid','keyId',
            'architecture','installerType','approval','issued','expires')
        if (@($ticket.PSObject.Properties).Count -ne $fields.Count) { return }
        foreach ($field in $fields) {
            if ($field -cnotin @($ticket.PSObject.Properties.Name)) { return }
            if ($field -in @('v','issued','expires')) {
                if ($ticket.$field -isnot [long] -and $ticket.$field -isnot [int]) { return }
            } elseif ($ticket.$field -isnot [string]) { return }
        }
        if ($ticket.v -ne 1 -or $ticket.approval -cnotmatch '^apr_[a-f0-9]{20}\z' -or
            $ticket.id -cnotmatch '^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*\z' -or $ticket.id.Length -gt 128 -or
            $ticket.version -cnotmatch '^[0-9][A-Za-z0-9]*(?:[.+_-][A-Za-z0-9]+)*\z' -or $ticket.version.Length -gt 64 -or
            $ticket.operation -cnotin @('install','upgrade') -or $ticket.source -cne 'winget' -or
            $ticket.architecture -cnotin @('X64','Arm64') -or $ticket.installerType -cnotin @('Msi','Wix') -or
            $ticket.machine -cne $Policy.machine -or $ticket.audience -cne $Policy.audience -or
            $ticket.agentSid -cne $Policy.agentSid -or $ticket.keyId -cne $Policy.keyId -or
            $ticket.issued -lt 0 -or $ticket.issued -gt $Now -or
            $ticket.expires -le $Now -or $ticket.expires -gt ($ticket.issued + 300)) { return }
        $matching = @($Policy.packages | Where-Object {
            $_.operation -ceq $ticket.operation -and $_.id -ceq $ticket.id -and
            $_.version -ceq $ticket.version -and $_.architecture -ceq $ticket.architecture -and
            $_.installerType -ceq $ticket.installerType
        })
        if ($matching.Count -eq 1) { return $ticket }
    } catch { return }
    finally { $rsa.Dispose() }
}

function Invoke-SudoPackage {
    param($Ticket, [scriptblock]$Install, [scriptblock]$Upgrade, [scriptblock]$Query)

    $options = @{
        Id = $Ticket.id; Version = $Ticket.version; Source = 'winget'; MatchOption = 'Equals'
        Scope = 'System'; Mode = 'Silent'; SkipDependencies = $true; Confirm = $false
        Architecture = $Ticket.architecture; InstallerType = $Ticket.installerType
    }
    $result = if ($Ticket.operation -ceq 'install') { & $Install $options } else { & $Upgrade $options }
    if ($null -eq $result -or $result -is [array] -or [string]$result.Status -cne 'Ok') { return $false }
    $installed = @(& $Query $Ticket.id)
    return ($installed.Count -eq 1 -and $installed[0].Id -ceq $Ticket.id -and
        $installed[0].InstalledVersion -ceq $Ticket.version)
}

function Write-SudoRecord {
    param([string]$Root, $Ticket, [string]$State)

    $record = [ordered]@{
        id = $Ticket.approval; machine = $Ticket.machine; state = $State; utc = [DateTimeOffset]::UtcNow.ToString('o')
        operation = $Ticket.operation; package = $Ticket.id; version = $Ticket.version
    }
    $encoded = $record | ConvertTo-Json -Compress
    $utf8 = New-Object Text.UTF8Encoding($false, $true)
    [IO.File]::AppendAllText((Join-Path $Root 'audit.jsonl'), ($encoded + [Environment]::NewLine), $utf8)
    $receipt = Join-Path (Join-Path $Root 'results') ($Ticket.approval + '.json')
    try {
        [IO.File]::WriteAllText(($receipt + '.tmp'), $encoded, $utf8)
        if ([IO.File]::Exists($receipt)) {
            [IO.File]::Replace(($receipt + '.tmp'), $receipt, [NullString]::Value)
        } else {
            [IO.File]::Move(($receipt + '.tmp'), $receipt)
        }
    } finally { [IO.File]::Delete($receipt + '.tmp') }
}

function Invoke-SudoSlot {
    param([string]$Envelope, [string]$Root, $Policy, [scriptblock]$RunPackage, [long]$Now)

    $ticket = Get-SudoTicket $Envelope $Policy $Now
    if ($null -eq $ticket) { return 'refused' }
    $claim = Join-Path $Root ('claim-' + $ticket.approval)
    try {
        $lock = [IO.File]::Open($claim, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } catch [IO.IOException] {
        if ([IO.File]::Exists($claim)) { return 'replay' }
        throw
    }
    try {
        $lock.WriteByte(1)
        $lock.Flush($true)
    } finally { $lock.Dispose() }

    if ($ticket.expires -le [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) {
        Write-SudoRecord $Root $ticket 'failed'
        return 'refused'
    }
    Write-SudoRecord $Root $ticket 'running'
    $state = 'failed'
    try {
        if ((& $RunPackage $ticket) -eq $true) { $state = 'succeeded' }
    } finally {
        Write-SudoRecord $Root $ticket $state
    }
    return $state
}

function Assert-SudoDirectory {
    param([string]$Path, [string]$Reader = '')

    $item = Get-Item -LiteralPath $Path -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected sudo broker directory.'
    }
    $acl = Get-Acl -LiteralPath $Path
    $trusted = @('S-1-5-18','S-1-5-32-544')
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
        throw 'Unexpected sudo broker owner or inherited permissions.'
    }
    $read = [Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
        if ($rule.IdentityReference.Value -cne $Reader -or ($rule.FileSystemRights -band (-bnot $read))) {
            throw 'Unexpected sudo broker ACL.'
        }
    }
}

function Assert-ProtectedModule {
    param([string]$Path)

    $module = Get-Item -LiteralPath $Path
    $tree = @($module.Directory)
    for ($parent = $module.Directory.Parent; $parent; $parent = $parent.Parent) {
        if ($parent.FullName -eq [Environment]::GetFolderPath('ProgramFiles')) { break }
        $tree += $parent
    }
    $tree += @(Get-ChildItem -LiteralPath $module.Directory.FullName -Recurse -Force)
    $trusted = @('S-1-5-18','S-1-5-32-544',
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $write = [Security.AccessControl.FileSystemRights]::Write -bor
        [Security.AccessControl.FileSystemRights]::Delete -bor
        [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
        [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
        [Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach ($item in $tree) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'WinGet module path is redirected.' }
        $acl = Get-Acl -LiteralPath $item.FullName
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
            throw 'Unexpected WinGet module owner.'
        }
        foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
                ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0 -and
                ($rule.FileSystemRights -band $write)) { throw 'WinGet module path is writable by another account.' }
        }
    }
}

function Start-SudoWorker {
    if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne 'S-1-5-18') {
        throw 'The worker requires LocalSystem.'
    }
    $root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'AgentprotoSudo'
    Assert-SudoDirectory $root
    $policy = Get-Content -LiteralPath (Join-Path $root 'policy.json') -Raw | ConvertFrom-Json
    Assert-SudoDirectory (Join-Path $root 'results') $policy.agentSid
    $env:PSModulePath = Join-Path $PSHOME 'Modules'
    Assert-ProtectedModule $policy.module
    Import-Module -Name $policy.module -ErrorAction Stop
    $runPackage = {
        param($ticket)
        Invoke-SudoPackage $ticket {
            param($options)
            Microsoft.WinGet.Client\Install-WinGetPackage @options -AcceptPackageAgreements -AcceptSourceAgreements
        } {
            param($options)
            Microsoft.WinGet.Client\Update-WinGetPackage @options -AcceptPackageAgreements -AcceptSourceAgreements
        } {
            param($id)
            Microsoft.WinGet.Client\Get-WinGetPackage -Id $id -Source winget -MatchOption Equals
        }
    }
    $inbox = [Microsoft.Win32.Registry]::Users.OpenSubKey("$($policy.agentSid)\Software\AgentprotoSudo")
    if ($null -eq $inbox) { return }
    try {
        for ($slot = 0; $slot -lt 16; ++$slot) {
            try {
                $envelope = $inbox.GetValue(('Slot{0:D2}' -f $slot), $null,
                    [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if ($envelope -isnot [string]) { continue }
                $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                Invoke-SudoSlot $envelope $root $policy $runPackage $now | Out-Null
            } catch {
                # An unavailable installer or malformed slot must not block other slots.
                Write-EventLog -LogName Application -Source AgentprotoSudo -EventId 1 -EntryType Error -Message 'The sudo broker could not process a slot.'
            }
        }
    } finally { $inbox.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') { Start-SudoWorker }
