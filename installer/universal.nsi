!pragma codepage 65001
!include "LogicLib.nsh"
!include "x64.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"

!define /ifndef BST_UNCHECKED 0
!define /ifndef BST_CHECKED 1

Name "TransferLab 0.4.9"
OutFile "TransferLab-Setup-0.4.9.exe"
RequestExecutionLevel user
Unicode true
SilentInstall normal
ShowInstDetails nevershow

Var CleanInstallCheckbox
Var CleanInstallSelected
Var SelectedInstaller
Var InstallerExitCode

Function .onInit
  StrCpy $CleanInstallSelected "0"
  StrCpy $InstallerExitCode "0"
FunctionEnd

Page custom CleanInstallOptionsPage CleanInstallOptionsLeave
Page instfiles

Function CleanInstallOptionsPage
  nsDialogs::Create 1018
  Pop $0
  \${If} $0 == error
    Abort
  \${EndIf}

  \${NSD_CreateCheckbox} 0 18u 100% 18u "Fazer instalação limpa (gerar um novo código para este computador)"
  Pop $CleanInstallCheckbox
  SendMessage $CleanInstallCheckbox \${BM_SETCHECK} \${BST_UNCHECKED} 0

  \${NSD_CreateLabel} 0 44u 100% 68u "Opcional. Apaga somente as configurações e a identidade do TransferLab neste computador, incluindo dispositivos salvos, histórico e logs. Arquivos recebidos e pastas de trabalho não serão apagados. Sem marcar esta opção, a atualização preserva seus dados e seu código atual."
  Pop $0

  nsDialogs::Show
FunctionEnd

Function CleanInstallOptionsLeave
  \${NSD_GetState} $CleanInstallCheckbox $CleanInstallSelected
  \${If} $CleanInstallSelected == \${BST_CHECKED}
    MessageBox MB_ICONWARNING|MB_YESNO|MB_DEFBUTTON2 "Confirma a instalação limpa? O código deste computador será renovado e os vínculos antigos serão removidos. Arquivos recebidos e pastas de trabalho permanecerão intactos." IDYES clean_confirmed
    Abort
    clean_confirmed:
    StrCpy $CleanInstallSelected "1"
  \${Else}
    StrCpy $CleanInstallSelected "0"
  \${EndIf}
FunctionEnd

Section "Install TransferLab"
  SetShellVarContext current
  StrCpy $SelectedInstaller "$TEMP\\TransferLab-Universal-0.4.9"
  CreateDirectory "$SelectedInstaller"

  \${If} \${RunningX64}
    DetailPrint "Windows 64 bits detectado. Preparando o instalador x64..."
    SetOutPath "$SelectedInstaller"
    File /oname=TransferLab-Setup-0.4.9-x64.exe "payload\\TransferLab-Setup-0.4.9-x64.exe"
    StrCpy $SelectedInstaller "$SelectedInstaller\\TransferLab-Setup-0.4.9-x64.exe"
  \${Else}
    DetailPrint "Windows 32 bits detectado. Preparando o instalador x86..."
    SetOutPath "$SelectedInstaller"
    File /oname=TransferLab-Setup-0.4.9-x86.exe "payload\\TransferLab-Setup-0.4.9-x86.exe"
    StrCpy $SelectedInstaller "$SelectedInstaller\\TransferLab-Setup-0.4.9-x86.exe"
  \${EndIf}

  IfFileExists "$SelectedInstaller" installer_ready installer_missing
  installer_missing:
    MessageBox MB_ICONSTOP "Não foi possível extrair o instalador compatível. Baixe novamente o pacote universal."
    SetErrorLevel 2
    Abort
  installer_ready:

  \${If} $CleanInstallSelected == "1"
    DetailPrint "Fechando o TransferLab para preparar a instalação limpa..."
    nsExec::ExecToLog 'taskkill /F /IM TransferLab.exe'
    System::Call 'Kernel32::SetEnvironmentVariableW(w "TRANSFERLAB_CLEAN_INSTALL", w "1")'
  \${EndIf}

  DetailPrint "Abrindo o instalador do TransferLab..."
  ExecWait '"$SelectedInstaller"' $InstallerExitCode

  SetOutPath "$TEMP"
  RMDir /r "$TEMP\\TransferLab-Universal-0.4.9"

  \${If} $InstallerExitCode != 0
    MessageBox MB_ICONEXCLAMATION "O instalador do TransferLab terminou com o código $InstallerExitCode. Nenhuma outra ação será executada."
    SetErrorLevel $InstallerExitCode
    Abort
  \${EndIf}

  DetailPrint "Instalação concluída."
SectionEnd
