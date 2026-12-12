Unicode true
RequestExecutionLevel user
Name "Agent Desk"
OutFile "..\dist\AgentDesk-Setup-${VERSION}-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\AgentDesk"
Icon "..\assets\desk.ico"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
AutoCloseWindow true
ShowInstDetails show
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentDesk"
Page instfiles
UninstPage instfiles
LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

Section
  SetOutPath "$INSTDIR"
  File /r "..\dist\AgentDesk\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Agent Desk"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\AgentDesk.exe"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  DetailPrint "正在配置 Codex 和 Claude Code..."
  nsExec::ExecToLog '"$INSTDIR\desk.exe" configure'
  Pop $0
  StrCmp $0 "0" configured
    MessageBox MB_ICONSTOP "配置失败，请检查用户目录权限和 Agent Desk 标记，再重新安装。" /SD IDOK
    SetErrorLevel 1
    Abort
  configured:
  CreateShortcut "$SMPROGRAMS\Agent Desk.lnk" "$INSTDIR\AgentDesk.exe"
  IfFileExists "$DESKTOP\Agent Desk.lnk" launch
    CreateShortcut "$DESKTOP\Agent Desk.lnk" "$INSTDIR\AgentDesk.exe"
    WriteRegDWORD HKCU "${KEY}" "DesktopLink" 1
  launch:
  IfSilent done
  Exec '"$INSTDIR\AgentDesk.exe"'
  done:
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog '"$INSTDIR\desk.exe" unconfigure'
  Pop $0
  StrCmp $0 "0" cleanup
    MessageBox MB_ICONSTOP "无法恢复配置，请检查用户目录和 Agent Desk 标记后重试。" /SD IDOK
    SetErrorLevel 1
    Abort
  cleanup:
  ReadRegDWORD $0 HKCU "${KEY}" "DesktopLink"
  StrCmp $0 1 0 +2
  Delete "$DESKTOP\Agent Desk.lnk"
  Delete "$SMPROGRAMS\Agent Desk.lnk"
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "local.agentdesk.widget"
  StrCmp $0 '"$INSTDIR\AgentDesk.exe" --agent-desk-at-login' 0 +2
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "local.agentdesk.widget"
  DeleteRegKey HKCU "${KEY}"
  !include "..\dist\remove.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
