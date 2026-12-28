!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  Push $2
  Push $3

  ReadRegStr $0 HKCU "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $1 HKCU "${UNINSTKEY}" "UninstallString"

  ; 去掉舊安裝程式寫入的外層雙引號。
  StrCpy $2 $0 1
  StrCpy $3 $0 1 -1
  ${If} $2 == '"'
  ${AndIf} $3 == '"'
    StrLen $2 $0
    IntOp $2 $2 - 2
    StrCpy $0 $0 $2 1
  ${EndIf}
  StrCpy $2 $1 1
  StrCpy $3 $1 1 -1
  ${If} $2 == '"'
  ${AndIf} $3 == '"'
    StrLen $2 $1
    IntOp $2 $2 - 2
    StrCpy $1 $1 $2 1
  ${EndIf}

  ${If} $0 != ""
  ${AndIf} $0 != $INSTDIR
    ${If} ${FileExists} "$1"
      ClearErrors
      ExecWait '"$1" /S _?=$0' $3
      ${If} ${Errors}
        DetailPrint "Could not run the previous per-user uninstaller: $1"
      ${ElseIf} $3 != 0
        DetailPrint "Previous per-user uninstaller exited with code $3; continuing installation."
      ${Else}
        ; 原地執行解除安裝後,刪除留下的解除安裝程式與空目錄。
        Delete "$0\uninstall.exe"
        RMDir "$0"
      ${EndIf}
    ${Else}
      DetailPrint "Previous per-user uninstaller not found: $1; continuing installation."
    ${EndIf}
  ${EndIf}

  ClearErrors
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; 移除 App 時 herdr 可能還在背景執行,herdr.exe 會因此刪不掉。
; 這時使用者已經確認移除、App 也關了:先請 herdr 正常結束,再強制結束還留著的,最後補刪檔案。
; 更新時不處理,App 會先問過使用者再關 herdr。
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$INSTDIR\herdr\herdr.exe"
    Push $0
    nsExec::Exec /TIMEOUT=5000 '"$INSTDIR\herdr\herdr.exe" server stop'
    Pop $0
    ; 只結束安裝資料夾裡的 herdr;系統回報的路徑可能帶 \\?\ 開頭,所以比對結尾。
    nsExec::Exec /TIMEOUT=20000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.Name -eq 'herdr.exe' -and $$_.ExecutablePath -like '*$INSTDIR\herdr\herdr.exe' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
    Pop $0
    ; 程序結束後,檔案要過一下才會解除占用。
    ${For} $0 1 20
      Delete "$INSTDIR\herdr\herdr.exe"
      ${IfNot} ${FileExists} "$INSTDIR\herdr\herdr.exe"
        ${Break}
      ${EndIf}
      Sleep 250
    ${Next}
    RMDir "$INSTDIR\herdr"
    RMDir "$INSTDIR"
    Pop $0
  ${EndIf}
!macroend
