; Afterpage per-user installer. Compile with the three absolute paths below.
; makensis /DAPP_EXE=... /DWEBVIEW=... /DOUTFILE=... setup.nsi
; Only the invoking account is touched. Never read the bridge or any user data.
Unicode true
ManifestSupportedOS all
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 16
SetDatablockOptimize on
CRCCheck force
ShowInstDetails nevershow
ShowUninstDetails nevershow
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

!define APP "续页 Afterpage"
!define VER "0.1.6"
!define OWNER "Kiasma1.Afterpage.0.1.6.x64"
!define EDGE "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\Kiasma1.Afterpage"
!define EXE "MemoryDesk.exe"
Name "${APP}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Afterpage"
BrandingText "Afterpage ${VER}"
VIProductVersion "0.1.6.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} 安装程序"
VIAddVersionKey "LegalCopyright" "Copyright © 2026 Kiasma1"
VIAddVersionKey "FileVersion" "${VER}"
VIAddVersionKey "ProductVersion" "${VER}"
!define MUI_ICON "afterpage.ico"
!define MUI_UNICON "afterpage.ico"
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "安装完成"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "续页已安装"
!define MUI_FINISHPAGE_TEXT "你可以从桌面或开始菜单打开续页。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "打开续页"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除续页程序和快捷方式。个人记忆和已有配置会保留。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var Sandbox
Var RegPath
Var DesktopLink
Var StartLink
Var FilePath
Var Digest
Var Mode
Var RealParent

!macro Die code message
    SetErrorLevel ${code}
    MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
    Quit
!macroend

; The optional silent test route must never create real shortcuts or an ARP entry.
; The final path component must be AfterpageSandbox, even for uninstall.
!macro Common prefix
!if "${prefix}" == "un."
Function un.onInit
!else
Function .onInit
!endif
    SetShellVarContext current
    SetRegView 64
    ${IfNot} ${AtLeastWin10}
    ${OrIfNot} ${IsNativeAMD64}
        !insertmacro Die 10 "续页需要 64 位 x64 Windows 10 或更新版本。"
    ${EndIf}
    System::Call 'kernel32::CreateMutexW(p 0,i 0,w "Local\Kiasma1.Afterpage.Setup")p.r1 ?e'
    Pop $0
    ${If} $1 P= 0
    ${OrIf} $0 = 183
        !insertmacro Die 11 "另一个安装或卸载任务正在运行。"
    ${EndIf}
    StrCpy $Sandbox 0
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/SANDBOX" $1
    IfErrors production
    IfSilent +2
    Goto invalid
    StrCpy $Sandbox 1
    ; Only the parent exists before a clean installation.
    ${GetFileName} "$INSTDIR" $1
    StrCmp $1 "AfterpageSandbox" 0 invalid
    ${GetParent} "$INSTDIR" $RealParent
    GetFullPathName $2 "$RealParent"
    StrCmp $2 "" invalid
    StrCmp $2 "$RealParent" 0 invalid
    IfFileExists "$RealParent\*.*" +2
    Goto invalid
    StrCpy $RegPath "Software\AfterpageInstallerTest-016"
    StrCpy $DesktopLink "$RealParent\AfterpageSandbox-Desktop.lnk"
    StrCpy $StartLink "$RealParent\AfterpageSandbox-Start.lnk"
    Goto validate
production:
    StrCpy $RealParent "$LOCALAPPDATA\Programs"
    !if "${prefix}" == "un."
        StrCmp $INSTDIR "$RealParent\Afterpage" 0 invalid
    !endif
    StrCpy $INSTDIR "$RealParent\Afterpage"
    StrCpy $RegPath "${ARP}"
    StrCpy $DesktopLink "$DESKTOP\${APP}.lnk"
    StrCpy $StartLink "$SMPROGRAMS\${APP}.lnk"
validate:
    StrLen $0 $INSTDIR
    IntCmp $0 215 invalid +1 invalid
    ; Reject reparse points instead of following a substituted application directory.
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR")i.r0'
    ${If} $0 != -1
        IntOp $0 $0 & 0x410
        StrCmp $0 16 0 invalid
    ${EndIf}
    ClearErrors
    Return
invalid:
    !insertmacro Die 12 "安装位置无效或不安全。"
FunctionEnd

; File ownership check for repair, rollback and uninstall. Read bounded regular
; files only. A missing or unreadable digest never authorizes replacement.
Function ${prefix}Fingerprint
    StrCpy $Digest ""
    System::Call 'kernel32::GetFileAttributesW(w "$FilePath")i.r0'
    IntOp $0 $0 & 0x410
    StrCmp $0 0 0 done
    ClearErrors
    FileOpen $0 "$FilePath" r
    IfErrors done
    FileSeek $0 0 END $1
    FileSeek $0 0 SET
    IntCmp $1 0 close close +1
    IntCmp $1 67108864 +1 +1 close
    System::Alloc $1
    Pop $2
    StrCmp $2 0 close
    System::Call 'kernel32::ReadFile(p r0,p r2,i r1,*i .r3,p 0)i.r4'
    StrCmp $4 0 free
    StrCmp $1 $3 0 free
    System::Alloc 32
    Pop $5
    StrCmp $5 0 free
    System::Call 'crypt32::CryptHashCertificate2(w "SHA256",i 0,p 0,p r2,i r1,p r5,*i 32)i.r4'
    StrCmp $4 0 release
    System::Call 'crypt32::CryptBinaryToStringW(p r5,i 32,i 0x4000000c,w .r6,*i 128)i.r4'
    StrCmp $4 0 release
    StrLen $4 $6
    StrCmp $4 64 0 release
    StrCpy $Digest $6
release:
    System::Free $5
free:
    System::Free $2
close:
    FileClose $0
done:
    ClearErrors
FunctionEnd

Function ${prefix}Owned
    ReadRegStr $0 HKCU "$RegPath" "Owner"
    StrCmp $0 "${OWNER}" 0 foreign
    ReadRegStr $0 HKCU "$RegPath" "InstallLocation"
    StrCmp $0 "$INSTDIR" 0 foreign
    ClearErrors
    Return
foreign:
    SetErrors
FunctionEnd
!macroend
!insertmacro Common ""
!insertmacro Common "un."

!macro Each macroName
    !insertmacro ${macroName} "Program" "$INSTDIR\${EXE}"
    !insertmacro ${macroName} "License" "$INSTDIR\LICENSE"
    !insertmacro ${macroName} "Notices" "$INSTDIR\THIRD_PARTY_NOTICES.md"
    !insertmacro ${macroName} "Identity" "$INSTDIR\Afterpage-Iris-Identity.pdf"
    !insertmacro ${macroName} "Desktop" "$DesktopLink"
    !insertmacro ${macroName} "Start" "$StartLink"
    !insertmacro ${macroName} "Uninstaller" "$INSTDIR\Uninstall.exe"
!macroend

!macro Empty name dest
    System::Call 'kernel32::GetFileAttributesW(w "${dest}")i.r0'
    StrCmp $0 -1 0 conflict
!macroend

!macro Place name source dest
    StrCpy $FilePath "$PLUGINSDIR\${source}"
    Call Fingerprint
    StrCmp $Digest "" failure
    ClearErrors
    WriteRegStr HKCU "$RegPath" "Digest${name}" "$Digest"
    IfErrors failure
    System::Call 'kernel32::CopyFileW(w "$FilePath",w "${dest}",i 1)i.r0'
    StrCmp $0 0 failure
    StrCpy $FilePath "${dest}"
    Call Fingerprint
    ReadRegStr $0 HKCU "$RegPath" "Digest${name}"
    StrCmp $0 "" failure
    StrCmp $0 $Digest 0 failure
!macroend

; Compare every path before the first deletion. The second pass checks each
; file again immediately before deleting it. Directories are removed only empty.
!macro Inspect prefix name dest
    StrCpy $FilePath "${dest}"
    System::Call 'kernel32::GetFileAttributesW(w "$FilePath")i.r0'
    ${If} $0 != -1
        Call ${prefix}Fingerprint
        StrCmp $Digest "" mismatch
        ReadRegStr $0 HKCU "$RegPath" "Digest${name}"
        StrCmp $0 "$Digest" 0 mismatch
        ${If} $Mode == "check"
            ; Probe DELETE on every owned file before removing any of them.
            ; Unlike a read-only fingerprint, this detects a PDF viewer or
            ; other process that has the file open without FILE_SHARE_DELETE.
            System::Call 'kernel32::GetFileAttributesW(w "$FilePath")i.r0'
            IntOp $0 $0 & 0x411
            StrCmp $0 0 0 mismatch
            System::Call 'kernel32::CreateFileW(w "$FilePath",i 0x10000,i 7,p 0,i 3,i 0x00200000,p 0)p.r1'
            StrCmp $1 -1 mismatch
            System::Call 'kernel32::CloseHandle(p r1)'
        ${EndIf}
        ${If} $Mode == "remove"
            ClearErrors
            Delete "$FilePath"
            IfErrors mismatch
        ${EndIf}
    ${ElseIf} $Mode == "complete"
        Goto mismatch
    ${EndIf}
!macroend
!macro InspectInstall name dest
    !insertmacro Inspect "" "${name}" "${dest}"
!macroend
!macro InspectUninstall name dest
    !insertmacro Inspect "un." "${name}" "${dest}"
!macroend

!macro Validate prefix item
Function ${prefix}Validate
    Call ${prefix}Owned
    IfErrors mismatch
    !insertmacro Each ${item}
    ClearErrors
    Return
mismatch:
    SetErrors
FunctionEnd

Function ${prefix}Remove
    StrCpy $Mode "check"
    Call ${prefix}Validate
    IfErrors fail
    SetOutPath "$TEMP"
    StrCpy $Mode "remove"
    Call ${prefix}Validate
    IfErrors fail
    DeleteRegKey HKCU "$RegPath"
    IfErrors fail
    RMDir "$INSTDIR"
    ClearErrors
    Return
fail:
    SetErrors
FunctionEnd
!macroend
!insertmacro Validate "" InspectInstall
!insertmacro Validate "un." InspectUninstall

Function WebView
    ; EdgeUpdate registers per-machine on the 32-bit view. Check the current
    ; user's registration too, including when a per-user bootstrapper ran.
    SetRegView 32
    ReadRegStr $0 HKLM "${EDGE}" "pv"
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
        ReadRegStr $0 HKCU "${EDGE}" "pv"
    ${EndIf}
    SetRegView 64
    ClearErrors
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
        SetErrors
    ${EndIf}
FunctionEnd

Section "续页"
    ; A complete, unmodified installation of this version is already valid.
    ; Only a journal from a partial installation can be recovered here.
    ClearErrors
    ReadRegStr $0 HKCU "$RegPath" "Owner"
    IfErrors checkkey
    Call Owned
    IfErrors conflict
    ReadRegStr $0 HKCU "$RegPath" "State"
    StrCmp $0 "pending" repair
    StrCmp $0 "complete" 0 conflict
    StrCpy $Mode "complete"
    Call Validate
    IfErrors conflict
    Goto runtime
repair:
    Call Remove
    IfErrors conflict
checkkey:
    ; Do not adopt another application's registration or any existing payload.
    System::Call 'advapi32::RegOpenKeyExW(p 0x80000001,w "$RegPath",i 0,i 0x20119,*p .r0)i.r1'
    ${If} $1 = 0
        System::Call 'advapi32::RegCloseKey(p r0)'
        Goto conflict
    ${EndIf}
    StrCmp $1 2 0 conflict
    !insertmacro Each Empty
runtime:
    Call WebView
    IfErrors +2
    Goto ready
    StrCmp $Sandbox 1 noRuntime
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File /oname=WebView2Setup.exe "${WEBVIEW}"
    ExecWait '"$PLUGINSDIR\WebView2Setup.exe" /silent /install' $0
    Call WebView
    IfErrors noRuntime
ready:
    ReadRegStr $0 HKCU "$RegPath" "State"
    StrCmp $0 "complete" success
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    SetOverwrite on
    ClearErrors
    File /oname=MemoryDesk.exe "${APP_EXE}"
    File "..\..\LICENSE"
    File "..\..\THIRD_PARTY_NOTICES.md"
    File "..\..\Afterpage-Iris-Identity.pdf"
    WriteUninstaller "$PLUGINSDIR\Uninstall.exe"
    IfErrors unpackError
    ; Prepare recovery information before exposing any of the files.
    ClearErrors
    WriteRegStr HKCU "$RegPath" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "$RegPath" "State" "pending"
    WriteRegStr HKCU "$RegPath" "Owner" "${OWNER}"
    IfErrors regError
    SetOutPath "$INSTDIR"
    IfErrors failure
    !insertmacro Place "Program" "MemoryDesk.exe" "$INSTDIR\${EXE}"
    !insertmacro Place "License" "LICENSE" "$INSTDIR\LICENSE"
    !insertmacro Place "Notices" "THIRD_PARTY_NOTICES.md" "$INSTDIR\THIRD_PARTY_NOTICES.md"
    !insertmacro Place "Identity" "Afterpage-Iris-Identity.pdf" "$INSTDIR\Afterpage-Iris-Identity.pdf"
    !insertmacro Place "Uninstaller" "Uninstall.exe" "$INSTDIR\Uninstall.exe"
    ${If} $Sandbox == 1
        ${GetParameters} $0
        ClearErrors
        ${GetOptions} $0 "/FAILAFTERFILES" $1
        IfErrors +2
        Goto failure
    ${EndIf}
    ClearErrors
    CreateShortcut "$PLUGINSDIR\Desktop.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0 SW_SHOWNORMAL "" "续页 · Afterpage"
    CreateShortcut "$PLUGINSDIR\Start.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0 SW_SHOWNORMAL "" "续页 · Afterpage"
    IfErrors failure
    !insertmacro Place "Desktop" "Desktop.lnk" "$DesktopLink"
    !insertmacro Place "Start" "Start.lnk" "$StartLink"
    ClearErrors
    WriteRegStr HKCU "$RegPath" "DisplayName" "续页 · Afterpage"
    WriteRegStr HKCU "$RegPath" "Publisher" "Kiasma1"
    WriteRegStr HKCU "$RegPath" "DisplayVersion" "${VER}"
    WriteRegStr HKCU "$RegPath" "DisplayIcon" '"$INSTDIR\${EXE}",0'
    WriteRegStr HKCU "$RegPath" "URLInfoAbout" "https://github.com/Kiasma1/Afterpage"
    WriteRegStr HKCU "$RegPath" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "$RegPath" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegDWORD HKCU "$RegPath" "NoModify" 1
    WriteRegDWORD HKCU "$RegPath" "NoRepair" 1
    IfErrors failure
    StrCpy $Mode "complete"
    Call Validate
    IfErrors failure
    WriteRegStr HKCU "$RegPath" "State" "complete"
    IfErrors failure
success:
    SetErrorLevel 0
    Goto end
failure:
    Call Remove
    IfErrors incomplete
    !insertmacro Die 21 "安装失败，已回退本次文件。请关闭续页后重试。"
regError:
    DeleteRegKey HKCU "$RegPath"
unpackError:
    !insertmacro Die 22 "无法准备安装文件。请检查可用空间和当前用户权限。"
noRuntime:
    !insertmacro Die 23 "未找到 Microsoft Edge WebView2 运行时。请联网重试，或先安装 Microsoft WebView2 Runtime。"
conflict:
    !insertmacro Die 24 "安装目录、快捷方式或卸载信息有冲突。请先核对已有文件，或卸载旧版后重试。"
incomplete:
    !insertmacro Die 25 "部分文件被修改或占用。请检查安装目录，关闭占用程序后重试。"
end:
SectionEnd

Section "Uninstall"
    Call un.Remove
    IfErrors +2
    Goto done
    !insertmacro Die 26 "请先退出续页，再检查安装目录中的文件及快捷方式是否有变更。个人记忆已保留。"
done:
    SetErrorLevel 0
SectionEnd
