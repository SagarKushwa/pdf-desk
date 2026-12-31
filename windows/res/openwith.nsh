; Puts PDF Desk under "Open with" for PDFs, and in Windows' list of default apps.
; It never makes itself the default: that stays the person's own choice in Windows.
!define PD_ID "PDFDesk.pdf"
!define PD_CAP "Software\PDF Desk\Capabilities"
!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PD_ID}" "" "PDF document"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PD_ID}\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PD_ID}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "Software\Classes\.pdf\OpenWithProgids" "${PD_ID}" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}" "FriendlyAppName" "PDF Desk"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".pdf" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "${PD_CAP}" "ApplicationName" "PDF Desk"
  WriteRegStr SHELL_CONTEXT "${PD_CAP}" "ApplicationDescription" "Edit, sign, fill and combine PDFs. Files stay on your computer."
  WriteRegStr SHELL_CONTEXT "${PD_CAP}\FileAssociations" ".pdf" "${PD_ID}"
  WriteRegStr SHELL_CONTEXT "Software\RegisteredApplications" "PDF Desk" "${PD_CAP}"
  System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${PD_ID}"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.pdf\OpenWithProgids" "${PD_ID}"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  DeleteRegKey SHELL_CONTEXT "Software\PDF Desk"
  DeleteRegValue SHELL_CONTEXT "Software\RegisteredApplications" "PDF Desk"
  System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
