@echo off
setlocal EnableExtensions

set "REPO_DIR=%~dp0"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"
rem Release layout keeps program files in a subfolder; find it by its entry script.
if not exist "%REPO_DIR%\bin\feishu-harness-bot.mjs" for /d %%D in ("%REPO_DIR%\*") do if exist "%%~fD\bin\feishu-harness-bot.mjs" set "REPO_DIR=%%~fD"

set "VBS_FILE=%TEMP%\feishu-assistant-uninstall-%RANDOM%-%RANDOM%.vbs"
set "UNINSTALL_PS1=%REPO_DIR%\ops\uninstall-task.ps1"

if not exist "%UNINSTALL_PS1%" goto :missing_files

(
  echo Option Explicit
  echo Dim fso, shell, repoRoot, ps1Path, title, confirmMsg, doneMsg, errMsg, ans, q, cmd, rc
  echo Set fso = CreateObject^("Scripting.FileSystemObject"^)
  echo Set shell = CreateObject^("WScript.Shell"^)
  echo repoRoot = WScript.Arguments^(0^)
  echo ps1Path = WScript.Arguments^(1^)
  echo title = ChrW^(^&H505C^) ^& ChrW^(^&H6B62^) ^& ChrW^(^&H5E76^) ^& ChrW^(^&H5378^) ^& ChrW^(^&H8F7D^) ^& ChrW^(^&H98DE^) ^& ChrW^(^&H4E66^) ^& ChrW^(^&H52A9^) ^& ChrW^(^&H624B^)
  echo confirmMsg = ChrW^(^&H5373^) ^& ChrW^(^&H5C06^) ^& ChrW^(^&H505C^) ^& ChrW^(^&H6B62^) ^& ChrW^(^&H672C^) ^& ChrW^(^&H673A^) ^& ChrW^(^&H98DE^) ^& ChrW^(^&H4E66^) ^& ChrW^(^&H52A9^) ^& ChrW^(^&H624B^) ^& ChrW^(^&H7684^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H53F0^) ^& ChrW^(^&H670D^) ^& ChrW^(^&H52A1^) ^& ChrW^(^&H548C^) ^& ChrW^(^&H914D^) ^& ChrW^(^&H7F6E^) ^& ChrW^(^&H7F51^) ^& ChrW^(^&H9875^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H6E05^) ^& ChrW^(^&H6389^) ^& ChrW^(^&H5F00^) ^& ChrW^(^&H673A^) ^& ChrW^(^&H81EA^) ^& ChrW^(^&H542F^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H5E76^) ^& ChrW^(^&H79FB^) ^& ChrW^(^&H9664^) ^& ChrW^(^&H88C5^) ^& ChrW^(^&H8FDB^) ^& ChrW^(^&H8C46^) ^& ChrW^(^&H5305^) ^& ChrW^(^&H5DE5^) ^& ChrW^(^&H4F5C^) ^& ChrW^(^&H7684^) ^& ChrW^(^&H672C^) ^& ChrW^(^&H673A^) ^& ChrW^(^&H6280^) ^& ChrW^(^&H80FD^) ^& ChrW^(^&H3002^) ^& ChrW^(^&H4E4B^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H53EF^) ^& ChrW^(^&H4EE5^) ^& ChrW^(^&H76F4^) ^& ChrW^(^&H63A5^) ^& ChrW^(^&H5220^) ^& ChrW^(^&H6389^) ^& ChrW^(^&H8FD9^) ^& ChrW^(^&H4E2A^) ^& ChrW^(^&H6587^) ^& ChrW^(^&H4EF6^) ^& ChrW^(^&H5939^) ^& ChrW^(^&H3002^) ^& vbCrLf ^& vbCrLf ^& ChrW^(^&H662F^) ^& ChrW^(^&H5426^) ^& ChrW^(^&H7EE7^) ^& ChrW^(^&H7EED^) ^& ChrW^(^&HFF1F^)
  echo ans = MsgBox^(confirmMsg, 36, title^)
  echo If ans ^<^> 6 Then
  echo     On Error Resume Next
  echo     fso.DeleteFile WScript.ScriptFullName, True
  echo     WScript.Quit 0
  echo End If
  echo q = Chr^(34^)
  echo shell.CurrentDirectory = repoRoot
  echo cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " ^& q ^& ps1Path ^& q ^& " -StopBot"
  echo On Error Resume Next
  echo rc = shell.Run^(cmd, 0, True^)
  echo If Err.Number ^<^> 0 Or rc ^<^> 0 Then
  echo     Err.Clear
  echo     errMsg = ChrW^(^&H505C^) ^& ChrW^(^&H6B62^) ^& ChrW^(^&H6216^) ^& ChrW^(^&H5378^) ^& ChrW^(^&H8F7D^) ^& ChrW^(^&H8FC7^) ^& ChrW^(^&H7A0B^) ^& ChrW^(^&H672A^) ^& ChrW^(^&H5B8C^) ^& ChrW^(^&H5168^) ^& ChrW^(^&H6210^) ^& ChrW^(^&H529F^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H8BF7^) ^& ChrW^(^&H91CD^) ^& ChrW^(^&H8BD5^) ^& ChrW^(^&H3002^)
  echo     MsgBox errMsg, 48, title
  echo Else
  echo     doneMsg = ChrW^(^&H5DF2^) ^& ChrW^(^&H5168^) ^& ChrW^(^&H90E8^) ^& ChrW^(^&H505C^) ^& ChrW^(^&H6B62^) ^& ChrW^(^&H5E76^) ^& ChrW^(^&H6E05^) ^& ChrW^(^&H7406^) ^& ChrW^(^&H5E72^) ^& ChrW^(^&H51C0^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H73B0^) ^& ChrW^(^&H5728^) ^& ChrW^(^&H53EF^) ^& ChrW^(^&H4EE5^) ^& ChrW^(^&H76F4^) ^& ChrW^(^&H63A5^) ^& ChrW^(^&H5220^) ^& ChrW^(^&H6389^) ^& ChrW^(^&H8FD9^) ^& ChrW^(^&H4E2A^) ^& ChrW^(^&H6587^) ^& ChrW^(^&H4EF6^) ^& ChrW^(^&H5939^) ^& ChrW^(^&H3002^)
  echo     MsgBox doneMsg, 64, title
  echo End If
  echo fso.DeleteFile WScript.ScriptFullName, True
  echo On Error GoTo 0
) > "%VBS_FILE%"

start "" wscript.exe //B "%VBS_FILE%" "%REPO_DIR%" "%UNINSTALL_PS1%"
exit /b 0

:missing_files
(
  echo Option Explicit
  echo Dim fso, title, msg
  echo Set fso = CreateObject^("Scripting.FileSystemObject"^)
  echo title = ChrW^(^&H505C^) ^& ChrW^(^&H6B62^) ^& ChrW^(^&H5E76^) ^& ChrW^(^&H5378^) ^& ChrW^(^&H8F7D^) ^& ChrW^(^&H98DE^) ^& ChrW^(^&H4E66^) ^& ChrW^(^&H52A9^) ^& ChrW^(^&H624B^)
  echo msg = ChrW^(^&H672A^) ^& ChrW^(^&H627E^) ^& ChrW^(^&H5230^) ^& ChrW^(^&H5378^) ^& ChrW^(^&H8F7D^) ^& ChrW^(^&H811A^) ^& ChrW^(^&H672C^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H8BF7^) ^& ChrW^(^&H5148^) ^& ChrW^(^&H89E3^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H6587^) ^& ChrW^(^&H4EF6^) ^& ChrW^(^&H5939^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H518D^) ^& ChrW^(^&H8FD0^) ^& ChrW^(^&H884C^) ^& ChrW^(^&H3002^)
  echo MsgBox msg, 48, title
  echo On Error Resume Next
  echo fso.DeleteFile WScript.ScriptFullName, True
) > "%VBS_FILE%"
start "" wscript.exe //B "%VBS_FILE%"
exit /b 1
