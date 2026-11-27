Option Explicit

Function ResolveNodeExe(fso, shell)
    Dim candidates, i, p
    candidates = Array( _
        shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
        shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe"), _
        "node.exe" _
    )
    For i = 0 To UBound(candidates)
        p = candidates(i)
        If p = "node.exe" Then
            ResolveNodeExe = p
            Exit Function
        ElseIf fso.FileExists(p) Then
            ResolveNodeExe = p
            Exit Function
        End If
    Next
    ResolveNodeExe = "node.exe"
End Function

Function IsNode22OrNewer(shell, nodeExe)
    Dim q, checkCmd, rc
    q = Chr(34)
    checkCmd = q & nodeExe & q & " -e " & q & "process.exit(parseInt(process.versions.node,10)>=22?0:2)" & q
    On Error Resume Next
    rc = shell.Run(checkCmd, 0, True)
    If Err.Number <> 0 Then
        Err.Clear
        IsNode22OrNewer = False
    Else
        IsNode22OrNewer = (rc = 0)
    End If
    On Error GoTo 0
End Function

Dim fso, shell, procEnv, repoRoot, pkgJson, binScript, unboxScript, fallbackScript, nodeExe, nodeDir, npmBin, entryScript, entryArgs, logsDir, logFile, q, cmd, titleText, msgText, choice
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set procEnv = shell.Environment("Process")

repoRoot = fso.GetParentFolderName(WScript.ScriptFullName)
pkgJson = fso.BuildPath(repoRoot, "package.json")
binScript = fso.BuildPath(repoRoot, "bin\feishu-harness-bot.mjs")
unboxScript = fso.BuildPath(repoRoot, "src\onboarding\unbox-bootstrap.mjs")
fallbackScript = fso.BuildPath(repoRoot, "src\index.mjs")

If Not fso.FileExists(pkgJson) Or Not fso.FileExists(binScript) Then
    titleText = ChrW(&H8BF7) & ChrW(&H5148) & ChrW(&H89E3) & ChrW(&H538B) & ChrW(&H6587) & ChrW(&H4EF6) & ChrW(&H5939)
    msgText = ChrW(&H8BF7) & ChrW(&H5148) & ChrW(&H53F3) & ChrW(&H952E) & ChrW(&H538B) & ChrW(&H7F29) & ChrW(&H5305) & ChrW(&H9009) & ChrW(&H62E9) & ChrW(&H300C) & ChrW(&H5168) & ChrW(&H90E8) & ChrW(&H89E3) & ChrW(&H538B) & ChrW(&H7F29) & ChrW(&H300D) & ChrW(&HFF0C) & ChrW(&H89E3) & ChrW(&H538B) & ChrW(&H5230) & ChrW(&H666E) & ChrW(&H901A) & ChrW(&H6587) & ChrW(&H4EF6) & ChrW(&H5939) & ChrW(&H540E) & ChrW(&H518D) & ChrW(&H53CC) & ChrW(&H51FB) & ChrW(&H8FD0) & ChrW(&H884C) & ChrW(&H3002)
    MsgBox msgText, 48, titleText
    WScript.Quit 1
End If

logsDir = fso.BuildPath(repoRoot, "logs")
logFile = fso.BuildPath(logsDir, "bootstrap.log")
If Not fso.FolderExists(logsDir) Then
    On Error Resume Next
    fso.CreateFolder logsDir
    On Error GoTo 0
End If

q = Chr(34)
nodeExe = ResolveNodeExe(fso, shell)
nodeDir = fso.GetParentFolderName(nodeExe)
npmBin = shell.ExpandEnvironmentStrings("%APPDATA%\npm")
If Len(nodeDir) > 0 Then
    procEnv("PATH") = nodeDir & ";" & npmBin & ";" & procEnv("PATH")
End If

If Not IsNode22OrNewer(shell, nodeExe) Then
    titleText = ChrW(&H98DE) & ChrW(&H4E66) & " AI " & ChrW(&H52A9) & ChrW(&H624B)
    msgText = ChrW(&H7535) & ChrW(&H8111) & ChrW(&H91CC) & ChrW(&H8FD8) & ChrW(&H5C11) & ChrW(&H4E00) & ChrW(&H4E2A) & ChrW(&H57FA) & ChrW(&H7840) & ChrW(&H8FD0) & ChrW(&H884C) & ChrW(&H73AF) & ChrW(&H5883) & ChrW(&HFF08) & "Node.js 22" & ChrW(&HFF09) & ChrW(&H3002) & ChrW(&H70B9) & ChrW(&H300C) & ChrW(&H786E) & ChrW(&H5B9A) & ChrW(&H300D) & ChrW(&H4E3A) & ChrW(&H4F60) & ChrW(&H6253) & ChrW(&H5F00) & ChrW(&H5B98) & ChrW(&H65B9) & ChrW(&H4E0B) & ChrW(&H8F7D) & ChrW(&H9875) & ChrW(&HFF0C) & ChrW(&H5B89) & ChrW(&H88C5) & ChrW(&H5B8C) & ChrW(&H6210) & ChrW(&H540E) & ChrW(&H518D) & ChrW(&H53CC) & ChrW(&H51FB) & ChrW(&H672C) & ChrW(&H6587) & ChrW(&H4EF6) & ChrW(&H5373) & ChrW(&H53EF) & ChrW(&H3002)
    choice = MsgBox(msgText, 65, titleText)
    If choice = 1 Then
        shell.Run "https://nodejs.org/zh-cn/download", 1, False
    End If
    WScript.Quit 1
End If

If fso.FileExists(unboxScript) Then
    entryScript = unboxScript
    entryArgs = " --open-browser --log-file " & q & logFile & q
ElseIf fso.FileExists(binScript) Then
    entryScript = binScript
    entryArgs = ""
ElseIf fso.FileExists(fallbackScript) Then
    entryScript = fallbackScript
    entryArgs = " --setup-web --open-browser"
Else
    WScript.Quit 1
End If

shell.CurrentDirectory = repoRoot
cmd = """" & nodeExe & """ """ & entryScript & """" & entryArgs

On Error Resume Next
shell.Run cmd, 0, False
If Err.Number <> 0 Then
    Err.Clear
    WScript.Quit 1
End If
On Error GoTo 0
