Option Explicit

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
        shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe") _
    )
    For i = 0 To UBound(candidates)
        p = candidates(i)
        If fso.FileExists(p) Then
            ResolveNodeExe = p
            Exit Function
        End If
    Next
    ResolveNodeExe = ""
End Function

Dim fso, shell, opsDir, ps1Path, idx, argName, explicitNodeExe, nodeExe, q, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

opsDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1Path = fso.BuildPath(opsDir, "run-bot.ps1")

If Not fso.FileExists(ps1Path) Then
    WScript.Quit 1
End If

explicitNodeExe = ""
idx = 0
Do While idx < WScript.Arguments.Count
    argName = WScript.Arguments(idx)
    If (argName = "--node-exe" Or argName = "-NodeExe") And idx + 1 < WScript.Arguments.Count Then
        explicitNodeExe = WScript.Arguments(idx + 1)
        idx = idx + 2
    Else
        idx = idx + 1
    End If
Loop

nodeExe = ResolveNodeExe(fso, shell, explicitNodeExe)
q = Chr(34)
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " & q & ps1Path & q
If Len(nodeExe) > 0 Then
    cmd = cmd & " -NodeExe " & q & nodeExe & q
End If
shell.Run cmd, 0, False
