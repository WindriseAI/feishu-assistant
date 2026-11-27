Option Explicit

Function IsSafePortArg(val)
    Dim i, ch
    If Len(val) = 0 Or Len(val) > 5 Then
        IsSafePortArg = False
        Exit Function
    End If
    For i = 1 To Len(val)
        ch = Mid(val, i, 1)
        If ch < "0" Or ch > "9" Then
            IsSafePortArg = False
            Exit Function
        End If
    Next
    IsSafePortArg = True
End Function

Function IsSafeIdToken(val)
    Dim i, ch, code
    If Len(val) < 4 Or Len(val) > 64 Then
        IsSafeIdToken = False
        Exit Function
    End If
    For i = 1 To Len(val)
        ch = Mid(val, i, 1)
        code = Asc(ch)
        If Not ((code >= 48 And code <= 57) Or (code >= 65 And code <= 90) Or (code >= 97 And code <= 122) Or ch = "_" Or ch = "-") Then
            IsSafeIdToken = False
            Exit Function
        End If
    Next
    IsSafeIdToken = True
End Function

Function ResolveNodeExe(fso, shell, explicitNodeExe)
    Dim candidates, i, p
    If Len(explicitNodeExe) > 0 Then
        If fso.FileExists(explicitNodeExe) Then
            ResolveNodeExe = explicitNodeExe
            Exit Function
        End If
    End If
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

Dim fso, shell, procEnv, opsDir, repoRoot, entryScript, extraArgs, explicitNodeExe, nodeExe, nodeDir, npmBin, idx, argName, argVal, portNum, q, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set procEnv = shell.Environment("Process")

opsDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(opsDir)
entryScript = fso.BuildPath(repoRoot, "src\index.mjs")

If Not fso.FileExists(entryScript) Then
    WScript.Quit 1
End If

extraArgs = ""
explicitNodeExe = ""
idx = 0
Do While idx < WScript.Arguments.Count
    argName = WScript.Arguments(idx)
    If argName = "--port" And idx + 1 < WScript.Arguments.Count Then
        argVal = WScript.Arguments(idx + 1)
        If IsSafePortArg(argVal) Then
            portNum = CLng(argVal)
            If portNum >= 0 And portNum <= 65535 Then
                extraArgs = extraArgs & " --port " & CStr(portNum)
            End If
        End If
        idx = idx + 2
    ElseIf argName = "--app-id" And idx + 1 < WScript.Arguments.Count Then
        argVal = WScript.Arguments(idx + 1)
        If IsSafeIdToken(argVal) Then
            extraArgs = extraArgs & " --app-id " & argVal
        End If
        idx = idx + 2
    ElseIf argName = "--node-exe" And idx + 1 < WScript.Arguments.Count Then
        explicitNodeExe = WScript.Arguments(idx + 1)
        idx = idx + 2
    Else
        idx = idx + 1
    End If
Loop

nodeExe = ResolveNodeExe(fso, shell, explicitNodeExe)
nodeDir = fso.GetParentFolderName(nodeExe)
npmBin = shell.ExpandEnvironmentStrings("%APPDATA%\npm")
If Len(nodeDir) > 0 Then
    procEnv("PATH") = nodeDir & ";" & npmBin & ";" & procEnv("PATH")
End If

q = Chr(34)
shell.CurrentDirectory = repoRoot
cmd = q & nodeExe & q & " " & q & entryScript & q & " --setup-web --setup-web-worker" & extraArgs

On Error Resume Next
shell.Run cmd, 0, False
If Err.Number <> 0 Then
    Err.Clear
    WScript.Quit 1
End If
On Error GoTo 0
