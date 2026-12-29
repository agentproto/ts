!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode != 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "sh.agentproto.desktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "sh.agentproto.desktop"
  ${EndIf}
!macroend

; The 0.2.0 release also shipped an MSI. Installed beside this per-user
; installer it would leave two versions, so remove it first. The MSI is per
; machine: without administrator rights msiexec fails, and the install stops
; with a message rather than leave two versions side by side.
!macro NSIS_HOOK_PREINSTALL
  SetRegView 64
  StrCpy $R0 0
  agentproto_msi_next:
    EnumRegKey $R1 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall" $R0
    StrCmp $R1 "" agentproto_msi_done
    IntOp $R0 $R0 + 1
    ReadRegStr $R2 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\$R1" "DisplayName"
    StrCmp $R2 "${PRODUCTNAME}" 0 agentproto_msi_next
    ReadRegDWORD $R3 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\$R1" "WindowsInstaller"
    IntCmp $R3 1 +1 agentproto_msi_next agentproto_msi_next
    ExecWait 'msiexec.exe /x $R1 /qn /norestart' $R4
    ${If} $R4 = 0
    ${OrIf} $R4 = 3010
      StrCpy $R0 0
    ${Else}
      MessageBox MB_ICONSTOP|MB_OK "The earlier agentproto MSI install could not be removed (exit code $R4). Remove it from Installed apps as an administrator, then run this installer again." /SD IDOK
      Abort
    ${EndIf}
    Goto agentproto_msi_next
  agentproto_msi_done:
!macroend
