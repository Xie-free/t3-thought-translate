Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "node"
args = ""
For Each a In WScript.Arguments
  args = args & " """ & Replace(a, """", """""") & """"
Next
cmd = nodeExe & " """ & dir & "\launch-t3-thought-cn.cjs""" & args
sh.Run cmd, 0, False
