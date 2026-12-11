; Wangle.AI Media NSIS installer hooks (included by Tauri's NSIS template).
; Registers the browser native messaging host and the magnet: link handler for the
; current user, and removes them again on uninstall.

; Show the install log on the progress page instead of hiding it behind "Show details".
ShowInstDetails show

; The browser keeps the native messaging host running while the extension is connected, which
; locks wangle-media-host.exe. Stop it before files are replaced or removed; the extension
; reconnects on its own afterwards. Copies moved aside by an earlier update (see below) go too.
!macro PRISM_STOP_HOST
  DetailPrint "Stopping the browser helper..."
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM wangle-media-host.exe'
  Sleep 300
  Delete "$INSTDIR\wangle-media-host.old*.exe"
!macroend

; The extension starts the host again with its next message, often before the installer gets
; to the file, and writing it then fails ("Error opening file for writing"). Windows lets a
; running program be renamed, so a host that is still there is moved aside and the new one is
; written under its name. The moved copy is deleted by the next update or uninstall.
!macro PRISM_FREE_HOST_FILE
  ClearErrors
  Delete "$INSTDIR\wangle-media-host.exe"
  ${If} ${Errors}
    StrCpy $R9 0
    ${Do}
      IntOp $R9 $R9 + 1
    ${LoopWhile} ${FileExists} "$INSTDIR\wangle-media-host.old$R9.exe"
    DetailPrint "The browser helper is in use; moving it aside."
    Rename "$INSTDIR\wangle-media-host.exe" "$INSTDIR\wangle-media-host.old$R9.exe"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PRISM_STOP_HOST
  !insertmacro PRISM_FREE_HOST_FILE
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "Registering browser integration..."
  nsExec::ExecToLog '"$INSTDIR\wangle-media-host.exe" register'
  WriteRegStr HKCU "Software\Classes\magnet" "" "URL:Magnet link"
  WriteRegStr HKCU "Software\Classes\magnet" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\magnet\DefaultIcon" "" "$INSTDIR\wangle-media.exe,0"
  WriteRegStr HKCU "Software\Classes\magnet\shell\open\command" "" '"$INSTDIR\wangle-media.exe" "%1"'
  ; Windows offers only registered applications in "Select an app to open this 'magnet' link"
  ; and in Default apps, once another program has claimed magnet links (#197): Wangle.AI Media's own
  ; ProgID, its capabilities, and its entry in RegisteredApplications.
  WriteRegStr HKCU "Software\Classes\Wangle.Media.Magnet" "" "Magnet link"
  WriteRegStr HKCU "Software\Classes\Wangle.Media.Magnet" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\Wangle.Media.Magnet\DefaultIcon" "" "$INSTDIR\wangle-media.exe,0"
  WriteRegStr HKCU "Software\Classes\Wangle.Media.Magnet\shell\open\command" "" '"$INSTDIR\wangle-media.exe" "%1"'
  WriteRegStr HKCU "Software\Wangle.AI Media\Capabilities" "ApplicationName" "Wangle.AI Media"
  WriteRegStr HKCU "Software\Wangle.AI Media\Capabilities" "ApplicationDescription" "Download manager for files, videos and torrents"
  WriteRegStr HKCU "Software\Wangle.AI Media\Capabilities" "ApplicationIcon" "$INSTDIR\wangle-media.exe,0"
  WriteRegStr HKCU "Software\Wangle.AI Media\Capabilities\URLAssociations" "magnet" "Wangle.Media.Magnet"
  WriteRegStr HKCU "Software\RegisteredApplications" "Wangle.AI Media" "Software\Wangle.AI Media\Capabilities"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Removing browser integration..."
  nsExec::ExecToLog '"$INSTDIR\wangle-media-host.exe" unregister'
  !insertmacro PRISM_STOP_HOST
  ; Only remove the magnet handler if it still points at this installation.
  ReadRegStr $0 HKCU "Software\Classes\magnet\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\wangle-media.exe" "%1"' 0 +2
    DeleteRegKey HKCU "Software\Classes\magnet"
  ; Wangle.AI Media's registration as a magnet handler (#197), when it belongs to this installation.
  ReadRegStr $0 HKCU "Software\Classes\Wangle.Media.Magnet\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\wangle-media.exe" "%1"' 0 +4
    DeleteRegKey HKCU "Software\Classes\Wangle.Media.Magnet"
    DeleteRegKey HKCU "Software\Wangle.AI Media\Capabilities"
    DeleteRegValue HKCU "Software\RegisteredApplications" "Wangle.AI Media"
!macroend
