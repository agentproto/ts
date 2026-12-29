param([Parameter(Mandatory)][string]$Bundle)

$ErrorActionPreference = 'Stop'
$entry = 'sh.agentproto.desktop'
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$approved = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$task = 'agentproto-daemon'
$install = Join-Path $env:LOCALAPPDATA 'agentproto'
$exe = Join-Path $install 'agentproto-desktop.exe'
$new = @(Get-ChildItem "$Bundle/nsis" -Filter '*-setup.exe')
if ($new.Count -ne 1) { throw 'Expected one NSIS installer' }

function Invoke-Installer($Path, $Arguments) {
    $result = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru
    if ($result.ExitCode -ne 0) { throw "$Path exited with $($result.ExitCode)" }
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -User $env:USERNAME | Out-Null
$before = Export-ScheduledTask -TaskName $task

$old = Join-Path $env:RUNNER_TEMP 'agentproto-0.2.0-setup.exe'
Invoke-WebRequest -Uri 'https://github.com/agentproto/ts/releases/download/desktop-v0.2.0/agentproto_0.2.0_x64-setup.exe' -OutFile $old
Invoke-Installer $old '/S'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\agentproto'
if ((Get-ItemPropertyValue $uninstallKey DisplayVersion) -ne '0.2.0') {
    throw 'The old per-user install is missing'
}

Invoke-Installer $new[0].FullName '/S'
if ((Get-ItemPropertyValue $uninstallKey DisplayVersion) -eq '0.2.0') {
    throw 'The old per-user install was not replaced'
}
Invoke-Installer $exe '--enable-tray-login'
$registered = Get-ItemPropertyValue $run $entry
if ($registered.Trim('"') -ne $exe) { throw "Unexpected tray login command: $registered" }

Invoke-Installer (Join-Path $install 'uninstall.exe') '/S'
if ((Test-Path $exe) -or (Test-Path $uninstallKey)) { throw 'Tray is still installed' }
foreach ($key in @($run, $approved, ($run -replace 'HKCU:', 'HKLM:'))) {
    if ((Get-Item $key -ErrorAction SilentlyContinue).Property -contains $entry) {
        throw "Tray login entry remains in $key"
    }
}
if ((Export-ScheduledTask -TaskName $task) -cne $before) { throw 'Daemon task changed' }
