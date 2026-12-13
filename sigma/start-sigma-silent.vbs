Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
trayVbs = fso.BuildPath(dir, "scripts\sigma-tray.vbs")
shell.Run "wscript.exe """ & trayVbs & """", 0, False
