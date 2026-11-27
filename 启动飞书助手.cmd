@echo off
setlocal EnableExtensions

set "REPO_DIR=%~dp0"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"
rem Release layout keeps program files in a subfolder; find it by its entry script.
if not exist "%REPO_DIR%\bin\feishu-harness-bot.mjs" for /d %%D in ("%REPO_DIR%\*") do if exist "%%~fD\bin\feishu-harness-bot.mjs" set "REPO_DIR=%%~fD"

set "VBS_FILE=%TEMP%\feishu-assistant-launch-%RANDOM%-%RANDOM%.vbs"

if not exist "%REPO_DIR%\bin\feishu-harness-bot.mjs" goto :not_extracted
if not exist "%REPO_DIR%\package.json" goto :not_extracted

set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE goto :missing_node

for %%I in ("%NODE_EXE%") do set "PATH=%%~dpI;%APPDATA%\npm;%PATH%"

"%NODE_EXE%" -e "process.exit(parseInt(process.versions.node,10)>=22?0:2)" >nul 2>&1
if errorlevel 1 goto :missing_node

goto :launch_hidden

:not_extracted
(
  echo Option Explicit
  echo Dim fso, msg, title
  echo Set fso = CreateObject^("Scripting.FileSystemObject"^)
  echo title = ChrW^(^&H8BF7^) ^& ChrW^(^&H5148^) ^& ChrW^(^&H89E3^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H6587^) ^& ChrW^(^&H4EF6^) ^& ChrW^(^&H5939^)
  echo msg = ChrW^(^&H8BF7^) ^& ChrW^(^&H5148^) ^& ChrW^(^&H53F3^) ^& ChrW^(^&H952E^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H7F29^) ^& ChrW^(^&H5305^) ^& ChrW^(^&H9009^) ^& ChrW^(^&H62E9^) ^& ChrW^(^&H300C^) ^& ChrW^(^&H5168^) ^& ChrW^(^&H90E8^) ^& ChrW^(^&H89E3^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H7F29^) ^& ChrW^(^&H300D^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H89E3^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H5230^) ^& ChrW^(^&H666E^) ^& ChrW^(^&H901A^) ^& ChrW^(^&H6587^) ^& ChrW^(^&H4EF6^) ^& ChrW^(^&H5939^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H518D^) ^& ChrW^(^&H53CC^) ^& ChrW^(^&H51FB^) ^& ChrW^(^&H8FD0^) ^& ChrW^(^&H884C^) ^& ChrW^(^&HFF08^) ^& ChrW^(^&H4E0D^) ^& ChrW^(^&H8981^) ^& ChrW^(^&H76F4^) ^& ChrW^(^&H63A5^) ^& ChrW^(^&H5728^) ^& ChrW^(^&H538B^) ^& ChrW^(^&H7F29^) ^& ChrW^(^&H5305^) ^& ChrW^(^&H9884^) ^& ChrW^(^&H89C8^) ^& ChrW^(^&H7A97^) ^& ChrW^(^&H53E3^) ^& ChrW^(^&H91CC^) ^& ChrW^(^&H53CC^) ^& ChrW^(^&H51FB^) ^& ChrW^(^&HFF09^) ^& ChrW^(^&H3002^)
  echo MsgBox msg, 48, title
  echo On Error Resume Next
  echo fso.DeleteFile WScript.ScriptFullName, True
) > "%VBS_FILE%"
start "" wscript.exe //B "%VBS_FILE%"
exit /b 1

:missing_node
(
  echo Option Explicit
  echo Dim fso, shell, msg, title, ans
  echo Set fso = CreateObject^("Scripting.FileSystemObject"^)
  echo Set shell = CreateObject^("WScript.Shell"^)
  echo title = ChrW^(^&H98DE^) ^& ChrW^(^&H4E66^) ^& " AI " ^& ChrW^(^&H52A9^) ^& ChrW^(^&H624B^)
  echo msg = ChrW^(^&H672A^) ^& ChrW^(^&H68C0^) ^& ChrW^(^&H6D4B^) ^& ChrW^(^&H5230^) ^& " Node.js 22 " ^& ChrW^(^&H53CA^) ^& ChrW^(^&H4EE5^) ^& ChrW^(^&H4E0A^) ^& ChrW^(^&H7248^) ^& ChrW^(^&H672C^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H8BF7^) ^& ChrW^(^&H5148^) ^& ChrW^(^&H5B89^) ^& ChrW^(^&H88C5^) ^& ChrW^(^&H6216^) ^& ChrW^(^&H5347^) ^& ChrW^(^&H7EA7^) ^& " Node.js " ^& ChrW^(^&H540E^) ^& ChrW^(^&H518D^) ^& ChrW^(^&H53CC^) ^& ChrW^(^&H51FB^) ^& ChrW^(^&H6253^) ^& ChrW^(^&H5F00^) ^& ChrW^(^&H3002^) ^& vbCrLf ^& vbCrLf ^& ChrW^(^&H662F^) ^& ChrW^(^&H5426^) ^& ChrW^(^&H73B0^) ^& ChrW^(^&H5728^) ^& ChrW^(^&H6253^) ^& ChrW^(^&H5F00^) ^& " Node.js " ^& ChrW^(^&H5B98^) ^& ChrW^(^&H7F51^) ^& ChrW^(^&H4E0B^) ^& ChrW^(^&H8F7D^) ^& ChrW^(^&H9875^) ^& ChrW^(^&HFF1F^)
  echo ans = MsgBox^(msg, 36, title^)
  echo If ans = 6 Then
  echo     shell.Run "https://nodejs.org/zh-cn/download", 1, False
  echo End If
  echo On Error Resume Next
  echo fso.DeleteFile WScript.ScriptFullName, True
) > "%VBS_FILE%"
start "" wscript.exe //B "%VBS_FILE%"
exit /b 1

:launch_hidden
(
  echo Option Explicit
  echo Dim fso, shell, procEnv, repoRoot, nodeExe, nodeDir, npmBin, unboxScript, fallbackScript, entryScript, sdkMarker, logsDir, logFile, title, q, cmd, rc, errMsg
  echo Set fso = CreateObject^("Scripting.FileSystemObject"^)
  echo Set shell = CreateObject^("WScript.Shell"^)
  echo Set procEnv = shell.Environment^("Process"^)
  echo repoRoot = WScript.Arguments^(0^)
  echo nodeExe = WScript.Arguments^(1^)
  echo nodeDir = fso.GetParentFolderName^(nodeExe^)
  echo npmBin = shell.ExpandEnvironmentStrings^("%APPDATA%\npm"^)
  echo If Len^(nodeDir^) ^> 0 Then
  echo     procEnv^("PATH"^) = nodeDir ^& ";" ^& npmBin ^& ";" ^& procEnv^("PATH"^)
  echo End If
  echo unboxScript = fso.BuildPath^(repoRoot, "src\onboarding\unbox-bootstrap.mjs"^)
  echo fallbackScript = fso.BuildPath^(repoRoot, "bin\feishu-harness-bot.mjs"^)
  echo sdkMarker = fso.BuildPath^(repoRoot, "node_modules\@larksuiteoapi\node-sdk\package.json"^)
  echo logsDir = fso.BuildPath^(repoRoot, "logs"^)
  echo logFile = fso.BuildPath^(logsDir, "bootstrap.log"^)
  echo title = ChrW^(^&H98DE^) ^& ChrW^(^&H4E66^) ^& " AI " ^& ChrW^(^&H52A9^) ^& ChrW^(^&H624B^)
  echo If Not fso.FolderExists^(logsDir^) Then
  echo     On Error Resume Next
  echo     fso.CreateFolder logsDir
  echo     On Error GoTo 0
  echo End If
  echo If Not fso.FileExists^(sdkMarker^) Then
  echo     shell.Popup ChrW^(^&H9996^) ^& ChrW^(^&H6B21^) ^& ChrW^(^&H542F^) ^& ChrW^(^&H52A8^) ^& ChrW^(^&H6B63^) ^& ChrW^(^&H5728^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H53F0^) ^& ChrW^(^&H51C6^) ^& ChrW^(^&H5907^) ^& ChrW^(^&H8FD0^) ^& ChrW^(^&H884C^) ^& ChrW^(^&H73AF^) ^& ChrW^(^&H5883^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H5B8C^) ^& ChrW^(^&H6210^) ^& ChrW^(^&H540E^) ^& ChrW^(^&H4F1A^) ^& ChrW^(^&H81EA^) ^& ChrW^(^&H52A8^) ^& ChrW^(^&H6253^) ^& ChrW^(^&H5F00^) ^& ChrW^(^&H6D4F^) ^& ChrW^(^&H89C8^) ^& ChrW^(^&H5668^) ^& ChrW^(^&H3002^), 2, title, 64
  echo End If
  echo shell.CurrentDirectory = repoRoot
  echo q = Chr^(34^)
  echo If fso.FileExists^(unboxScript^) Then
  echo     entryScript = unboxScript
  echo     cmd = q ^& nodeExe ^& q ^& " " ^& q ^& entryScript ^& q ^& " --open-browser --log-file " ^& q ^& logFile ^& q
  echo Else
  echo     entryScript = fallbackScript
  echo     cmd = q ^& nodeExe ^& q ^& " " ^& q ^& entryScript ^& q
  echo End If
  echo On Error Resume Next
  echo rc = shell.Run^(cmd, 0, True^)
  echo If Err.Number ^<^> 0 Or rc ^<^> 0 Then
  echo     Err.Clear
  echo     errMsg = ChrW^(^&H542F^) ^& ChrW^(^&H52A8^) ^& ChrW^(^&H5931^) ^& ChrW^(^&H8D25^) ^& ChrW^(^&HFF0C^) ^& ChrW^(^&H8BF7^) ^& ChrW^(^&H67E5^) ^& ChrW^(^&H770B^) ^& ChrW^(^&H65E5^) ^& ChrW^(^&H5FD7^) ^& ChrW^(^&HFF1A^) ^& vbCrLf ^& logFile
  echo     MsgBox errMsg, 48, title
  echo End If
  echo fso.DeleteFile WScript.ScriptFullName, True
  echo On Error GoTo 0
) > "%VBS_FILE%"

start "" wscript.exe //B "%VBS_FILE%" "%REPO_DIR%" "%NODE_EXE%"
exit /b 0
