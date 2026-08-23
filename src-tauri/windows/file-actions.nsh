!include LogicLib.nsh

!macro MAESTRAL_RUN_FILE_ACTIONS ACTION
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$INSTDIR\Manage-MaestralFileActions.ps1" -Action ${ACTION}'
  Pop $0
  ${If} $0 != 0
    DetailPrint "The Maestral Explorer package ${ACTION} action failed with status $0."
    SetErrorLevel 1
    SetErrors
    Abort
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro MAESTRAL_RUN_FILE_ACTIONS Register
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MAESTRAL_RUN_FILE_ACTIONS Unregister
!macroend
