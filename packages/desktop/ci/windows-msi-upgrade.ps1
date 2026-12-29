param([Parameter(Mandatory)][string]$Bundle)

# Install the published 0.2.0 MSI, install the new per-user installer over it,
# then check one version, one login entry, and a clean uninstall.
$ErrorActionPreference = 'Stop'
$entry = 'sh.agentproto.desktop'
$want = (Get-Content (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json).version
$new = @(Get-ChildItem "$Bundle/nsis" -Filter '*-setup.exe')
if ($new.Count -ne 1) { throw 'Expected one NSIS installer' }

function Get-Installs {
    $roots = @(
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    )
    foreach ($root in $roots) {
        Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
            $p = Get-ItemProperty $_.PSPath
            if ($p.DisplayName -eq 'agentproto') {
                [pscustomobject]@{ Key = $_.PSPath; Version = $p.DisplayVersion; Uninstall = $p.UninstallString }
            }
        }
    }
}

function Get-LoginEntries {
    $runs = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
    )
    foreach ($run in $runs) {
        $k = Get-Item $run -ErrorAction SilentlyContinue
        if ($k) {
            foreach ($name in $k.Property) {
                $value = [string]$k.GetValue($name)
                if ($name -like '*agentproto*' -or $value -like '*agentproto*') { "$run $name = $value" }
            }
        }
    }
    foreach ($folder in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('CommonStartup'))) {
        Get-ChildItem $folder -Filter '*agentproto*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
    }
    Get-ScheduledTask -ErrorAction SilentlyContinue |
        Where-Object { $_.TaskName -ne 'agentproto-daemon' -and (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ') -like '*agentproto*' } |
        ForEach-Object { "task $($_.TaskName)" }
}

function Show-State($Title) {
    Write-Host "== $Title"
    Get-Installs | Format-List | Out-String | Write-Host
    @(Get-LoginEntries) | ForEach-Object { Write-Host "login: $_" }
}

function Wait-Until($What, [scriptblock]$Done) {
    for ($i = 0; $i -lt 60; $i++) {
        if (& $Done) { return }
        Start-Sleep -Seconds 1
    }
    throw "Timed out: $What"
}

function Invoke-Quiet($Path, $Arguments) {
    $result = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru
    if (@(0, 3010) -notcontains $result.ExitCode) { throw "$Path exited with $($result.ExitCode)" }
}

$task = 'agentproto-daemon'
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -User $env:USERNAME | Out-Null
try {
    $before = Export-ScheduledTask -TaskName $task

    $msi = Join-Path $env:RUNNER_TEMP 'agentproto-0.2.0.msi'
    Invoke-WebRequest -Uri 'https://github.com/agentproto/ts/releases/download/desktop-v0.2.0/agentproto_0.2.0_x64_en-US.msi' -OutFile $msi
    Invoke-Quiet 'msiexec.exe' "/i `"$msi`" /qn /norestart"
    Show-State 'after the 0.2.0 MSI'
    $installs = @(Get-Installs)
    if ($installs.Count -ne 1 -or $installs[0].Version -ne '0.2.0') { throw 'The MSI install is not the single 0.2.0 version' }

    Invoke-Quiet $new[0].FullName '/S'
    Start-Sleep -Seconds 5
    Show-State 'after the new installer'
    $installs = @(Get-Installs)
    if ($installs.Count -ne 1) { throw "Expected one install after the upgrade, found $($installs.Count)" }
    if ($installs[0].Version -ne $want) { throw "Expected version $want, found $($installs[0].Version)" }

    $exe = Join-Path (Join-Path $env:LOCALAPPDATA 'agentproto') 'agentproto-desktop.exe'
    if (-not (Test-Path $exe)) { throw "Missing $exe" }
    Invoke-Quiet $exe '--enable-tray-login'
    $logins = @(Get-LoginEntries)
    Show-State 'after enabling the tray login'
    if ($logins.Count -ne 1) { throw "Expected one login entry, found $($logins.Count)" }

    $uninstall = $installs[0].Uninstall
    Invoke-Quiet ($uninstall.Trim('"')) '/S'
    Wait-Until 'uninstall' { @(Get-Installs).Count -eq 0 }
    Start-Sleep -Seconds 3
    Show-State 'after uninstall'
    if (@(Get-LoginEntries).Count -ne 0) { throw 'A login entry remains after uninstall' }
    foreach ($dir in @((Join-Path $env:LOCALAPPDATA 'agentproto'), (Join-Path $env:ProgramFiles 'agentproto'))) {
        if (Test-Path (Join-Path $dir 'agentproto-desktop.exe')) { throw "Executable remains in $dir" }
    }
    if ((Export-ScheduledTask -TaskName $task) -cne $before) { throw 'Daemon task changed' }
} finally {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
}
