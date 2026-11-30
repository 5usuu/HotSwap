Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
repoDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = repoDir
runtimeExe = fso.BuildPath(shell.ExpandEnvironmentStrings("%USERPROFILE%"), ".bun\bin\bun.exe")
If Not fso.FileExists(runtimeExe) Then
  runtimeExe = "bun"
End If
cmd = """" & runtimeExe & """ """ & repoDir & "\bin\hotswap.mjs"" app"
shell.Run cmd, 0, False
