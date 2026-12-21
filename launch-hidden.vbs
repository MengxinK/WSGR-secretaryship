' Hidden launcher for the SecretaryShip desktop pet.
' Usage: wscript.exe launch-hidden.vbs "<full path to the launcher .cmd>"
' The batch file is started with window style 0 (hidden), so no console stays open.
Option Explicit

Dim shell, target
If WScript.Arguments.Count < 1 Then
  WScript.Quit 1
End If
target = WScript.Arguments(0)

Set shell = CreateObject("WScript.Shell")
' window style 0 = hidden, False = do not wait for it to exit
shell.Run "cmd.exe /c call """ & target & """ --run", 0, False
