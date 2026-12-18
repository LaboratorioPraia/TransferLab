!include "LogicLib.nsh"
!include "x64.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"
Name "TransferLab 0.4.8"
OutFile "TransferLab-Setup-0.4.8.exe"
RequestExecutionLevel user
Unicode true
SilentInstall normal
ShowInstDetails show

Var CleanInstallCheckbox
Var CleanInstallSelected

Page custom CleanInstallOptionsPage CleanInstallOptionsLeave

Function CleanInstallOptionsPage
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 18u 100% 14u "Fazer instalação limpa (gerar um novo código para este computador)"
  Pop $CleanInstallCheckbox
  ${NSD_SetState} $CleanInstallCheckbox ${BST_UNCHECKED}
  ${NSD_CreateLabel} 0 42u 100% 56u "Esta opção apaga configurações, identidade/código, dispositivos salvos e confiáveis, histórico e logs deste computador. Arquivos recebidos e arquivos nas pastas de trabalho NÃO serão apagados. Deixe desmarcado para atualizar preservando tudo."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function CleanInstallOptionsLeave
  ${NSD_GetState} $CleanInstallCheckbox $CleanInstallSelected
  ${If} $CleanInstallSelected == ${BST_CHECKED}
    MessageBox MB_ICONEXCLAMATION|MB_YESNO|MB_DEFBUTTON2 "Confirma a instalação limpa? O código permanente deste computador será substituído e os vínculos com dispositivos antigos serão removidos. Arquivos recebidos permanecerão intactos." IDYES clean_confirmed
    Abort
    clean_confirmed:
    StrCpy $CleanInstallSelected "1"
  ${Else}
    StrCpy $CleanInstallSelected "0"
  ${EndIf}
FunctionEnd

Section "Install TransferLab"
  SetShellVarContext current
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "payload\TransferLab-Setup-0.4.8-x64.exe"
  File "payload\TransferLab-Setup-0.4.8-x86.exe"
  ${If} $CleanInstallSelected == "1"
    DetailPrint "Preparando instalação limpa e encerrando o TransferLab..."
    nsExec::ExecToLog 'taskkill /F /IM TransferLab.exe'
    RMDir /r "$APPDATA\TransferLab"
    System::Call 'Kernel32::SetEnvironmentVariableW(w "TRANSFERLAB_CLEAN_INSTALL", w "1")'
  ${EndIf}
  ${If} ${RunningX64}
    DetailPrint "Windows 64 bits detectado. Iniciando instalador x64..."
    ExecWait '"$PLUGINSDIR\TransferLab-Setup-0.4.8-x64.exe"' $0
  ${Else}
    DetailPrint "Windows 32 bits detectado. Iniciando instalador x86..."
    ExecWait '"$PLUGINSDIR\TransferLab-Setup-0.4.8-x86.exe"' $0
  ${EndIf}
  SetOutPath "$TEMP"
  Delete "$PLUGINSDIR\TransferLab-Setup-0.4.8-x64.exe"
  Delete "$PLUGINSDIR\TransferLab-Setup-0.4.8-x86.exe"
  RMDir "$PLUGINSDIR"
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION "O instalador do TransferLab terminou com código $0."
  ${EndIf}
SectionEnd
