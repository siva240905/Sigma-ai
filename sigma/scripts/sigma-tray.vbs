Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptsDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.BuildPath(scriptsDir, "sigma-tray.ps1")
activateArg = ""
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "--activate" Then
    activateArg = " -ActivateOnStart"
  End If
End If
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """" & activateArg, 0, False
