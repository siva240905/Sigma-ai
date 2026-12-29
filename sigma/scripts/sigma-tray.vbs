Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptsDir = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = fso.BuildPath(scriptsDir, "sigma-tray.exe")
activateArg = ""
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "--activate" Then
    activateArg = " --activate"
  End If
End If
shell.Run """" & exePath & """" & activateArg, 0, False
