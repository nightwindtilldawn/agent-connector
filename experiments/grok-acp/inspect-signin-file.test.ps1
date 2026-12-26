# Tests that inspect-signin-file.ps1 is strictly read-only and exposes no contents. They read the script's
# syntax tree, then run a copy pointed at an invented file in a temporary folder of their own.
#   powershell -NoProfile -ExecutionPolicy Bypass -File experiments\grok-acp\inspect-signin-file.test.ps1
param([string]$Script = (Join-Path $PSScriptRoot 'inspect-signin-file.ps1'))
$ErrorActionPreference = 'Stop'

$script:failed = 0
function Check([string]$what, $actual, $expected) {
  if (($null -ne $actual) -and ($actual.GetType() -eq $expected.GetType()) -and ($actual -ceq $expected)) { Write-Host ('ok - ' + $what) }
  else { $script:failed++; Write-Host ('FAIL - ' + $what + ': got <' + $actual + '>, expected <' + $expected + '>') }
}

$problems = $null
$tree = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$problems)
Check 'the script parses' @($problems).Count 0

# ---- What the script can do, from its syntax tree. ----
$commands = @($tree.FindAll({ $args[0] -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() } | Sort-Object -Unique)
$allowedCommands = 'Get-CimInstance', 'Get-Date', 'Get-Item', 'Join-Path', 'Show-Name', 'Show-Rules', 'Where-Object', 'Write-Host'
Check 'only reading and printing commands are used' (@($commands | Where-Object { $allowedCommands -cnotcontains $_ }) -join ', ') ''
Check 'no command name is computed at run time' @($commands | Where-Object { -not $_ }).Count 0

$calls = @($tree.FindAll({ $args[0] -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true))
$methods = @($calls | ForEach-Object { $_.Member.Extent.Text } | Sort-Object -Unique)
$allowedMethods = 'Dispose', 'GetAccessControl', 'GetAccessRules', 'GetBaseException', 'GetCurrent', 'GetOwner', 'GetType', 'IsInRole', 'Open', 'ToString', 'ToUniversalTime', 'Translate'
Check 'only harmless methods are called' (@($methods | Where-Object { $allowedMethods -cnotcontains $_ }) -join ', ') ''

$opens = @($calls | Where-Object { $_.Member.Extent.Text -eq 'Open' })
Check 'the file is opened in exactly two places' $opens.Count 2
foreach ($open in $opens) {
  $arguments = @($open.Arguments | ForEach-Object { $_.Extent.Text })
  Check 'an open names the sign-in file' $arguments[0] '$file'
  Check 'an open never creates or truncates' $arguments[1] "'Open'"
  Check 'an open asks for reading only' $arguments[2] "'Read'"
}
Check 'nothing is redirected to a file' @($tree.FindAll({ $args[0] -is [System.Management.Automation.Language.FileRedirectionAst] }, $true)).Count 0
Check 'no assignment to a drive, registry or environment path' @($tree.FindAll({ $args[0] -is [System.Management.Automation.Language.AssignmentStatementAst] -and $args[0].Left.Extent.Text -match ':' }, $true)).Count 0
$text = [IO.File]::ReadAllText($Script)
foreach ($word in 'Remove-', 'Set-', 'SetAccessControl', 'SetOwner', 'AccessRule(', '::Delete', '.Delete(', 'WriteAll', 'New-', 'Clear-', 'Move-', 'Copy-', 'Rename-', 'Add-', 'Out-File', 'Get-Content', 'ReadAll', 'ReadLine', 'StreamReader', '.Read(', '.Length', 'Invoke-', 'Start-', 'Stop-', 'icacls', 'takeown', 'attrib ', 'attrib.exe', 'cmd') {
  Check ('the script does not contain ' + $word) $text.Contains($word) $false
}

# ---- What it does and prints, on an invented file. ----
$work = Join-Path ([IO.Path]::GetTempPath()) ('inspect-test-' + [guid]::NewGuid().ToString('N'))
$folder = Join-Path $work '.grok'
New-Item -ItemType Directory -Path $folder | Out-Null
try {
  $target = Join-Path $folder 'auth.json'
  $marker = 'INVENTED-CONTENT-MARKER-7391'
  [IO.File]::WriteAllText($target, '{"key":"' + $marker + '"}')
  $recorded = "'C:\Users\AC-Grok-Qual\AppData\Local\ACGrokTrial\run-01\native-home\.grok'"
  Check 'the script names the recorded folder once' ([regex]::Matches($text, [regex]::Escape($recorded)).Count) 1
  $copy = Join-Path $work 'copy.ps1'
  [IO.File]::WriteAllText($copy, $text.Replace($recorded, "'" + $folder + "'"))

  $before = Get-Item -LiteralPath $target -Force
  $bytesBefore = [Convert]::ToBase64String([IO.File]::ReadAllBytes($target))
  $rulesBefore = [IO.File]::GetAccessControl($target).GetSecurityDescriptorSddlForm('Access, Owner, Group')
  $listBefore = (Get-ChildItem -LiteralPath $work -Force -Recurse | ForEach-Object { $_.FullName }) -join '|'

  $held = [IO.File]::Open($target, 'Open', 'Read', 'Read')
  try { $busy = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $copy 2>&1 | Out-String) } finally { $held.Dispose() }
  $free = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $copy 2>&1 | Out-String)

  $after = Get-Item -LiteralPath $target -Force
  Check 'the file bytes are unchanged' ([Convert]::ToBase64String([IO.File]::ReadAllBytes($target))) $bytesBefore
  Check 'the last write time is unchanged' $after.LastWriteTimeUtc.Ticks $before.LastWriteTimeUtc.Ticks
  Check 'the attributes are unchanged' ([string]$after.Attributes) ([string]$before.Attributes)
  Check 'the permissions are unchanged' ([IO.File]::GetAccessControl($target).GetSecurityDescriptorSddlForm('Access, Owner, Group')) $rulesBefore
  Check 'no file was added or removed' ((Get-ChildItem -LiteralPath $work -Force -Recurse | ForEach-Object { $_.FullName }) -join '|') $listBefore

  foreach ($output in $busy, $free) {
    Check 'the output never holds the contents' $output.Contains($marker) $false
    Check 'the output never holds the size' ($output -match 'bytes|size') $false
    Check 'the output says the file is present' $output.Contains('File: present | attributes: ') $true
    Check 'the output shows the file owner' $output.Contains('File owner: ') $true
    Check 'the output shows the folder owner' $output.Contains('Folder owner: ') $true
    Check 'the permissions were readable' $output.Contains('permissions could not be read') $false
    Check 'at least one permission rule is listed' ($output -match '(?m)^  Allow .+ : .+\((inherited|set on this item)\)') $true
    Check 'the output ends by saying nothing was changed' $output.TrimEnd().EndsWith('Nothing was changed. Paste these lines to the agent.') $true
  }
  Check 'a file held by another program is reported' $busy.Contains('Open for reading, alone: IOException (0x80070020)') $true
  Check 'a free file opens alone' $free.Contains('Open for reading, alone: succeeded') $true

  # A file that is not there: reported, and still nothing created.
  [IO.File]::Delete($target)
  $gone = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $copy 2>&1 | Out-String)
  Check 'a missing file is reported as not inspectable' $gone.Contains('File could not be inspected: ItemNotFoundException') $true
  Check 'a missing file is not created by the inspection' (Test-Path -LiteralPath $target) $false
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force
}

Write-Host ''
if ($script:failed) { Write-Host ($script:failed.ToString() + ' test(s) failed'); exit 1 }
Write-Host 'all inspect-signin-file tests passed'
exit 0
