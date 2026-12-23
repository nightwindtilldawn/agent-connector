# Read-only. Shows why the trial's sign-in file could not be removed, and whether a logon session of the
# trial account is left. It changes, deletes and unlocks nothing. It never reads or prints the file's
# contents or its size: only who owns it, who may do what with it, its attributes and its last write time.
# Run in an administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File C:\AgentConnectorTrial-02\inspect-signin-file.ps1
# Tests: experiments/grok-acp/inspect-signin-file.test.ps1, run by test/grok-trial-cleanup.test.ts.
$ErrorActionPreference = 'Continue'
$folder = 'C:\Users\AC-Grok-Qual\AppData\Local\ACGrokTrial\run-01\native-home\.grok'
$file = Join-Path $folder 'auth.json'

# Permission rules are read through .NET, not Get-Acl: Windows PowerShell started from PowerShell 7 can fail
# to load the module Get-Acl lives in.
function Show-Name($identity) { try { $identity.Translate([Security.Principal.NTAccount]).Value } catch { $identity.Value } }
function Show-Rules([string]$path, [string]$label, [bool]$isFolder) {
  try {
    $acl = if ($isFolder) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
    Write-Host ($label + ' owner: ' + (Show-Name $acl.GetOwner([Security.Principal.SecurityIdentifier])) + ' | inherits rules: ' + (-not $acl.AreAccessRulesProtected))
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) { Write-Host ('  ' + $rule.AccessControlType + ' ' + (Show-Name $rule.IdentityReference) + ' : ' + $rule.FileSystemRights + $(if ($rule.IsInherited) { ' (inherited)' } else { ' (set on this item)' })) }
  } catch { Write-Host ($label + ' permissions could not be read: ' + $_.Exception.GetBaseException().GetType().Name) }
}

Write-Host ('Time (UTC): ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss'))
Write-Host ('Administrator window: ' + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
try {
  $item = Get-Item -LiteralPath $file -Force -ErrorAction Stop
  Write-Host ('File: present | attributes: ' + $item.Attributes + ' | last written (UTC): ' + $item.LastWriteTimeUtc.ToString('yyyy-MM-dd HH:mm:ss'))
} catch { Write-Host ('File could not be inspected: ' + $_.Exception.GetBaseException().GetType().Name) }
Show-Rules $file 'File' $false
Show-Rules $folder 'Folder' $true

# Can it be opened at all, and does anything else hold it open? Each handle is closed at once and nothing
# is read through it.
try { $stream = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete'); $stream.Dispose(); Write-Host 'Open for reading, sharing with others: succeeded' }
catch { $cause = $_.Exception.GetBaseException(); Write-Host ('Open for reading, sharing with others: ' + $cause.GetType().Name + ' (0x' + ('{0:X8}' -f $cause.HResult) + ')') }
try { $stream = [IO.File]::Open($file, 'Open', 'Read', 'None'); $stream.Dispose(); Write-Host 'Open for reading, alone: succeeded' }
catch { $cause = $_.Exception.GetBaseException(); Write-Host ('Open for reading, alone: ' + $cause.GetType().Name + ' (0x' + ('{0:X8}' -f $cause.HResult) + ')') }

# The cleanup saw one logon session of the trial account left. Read it again from this administrator window.
try { Write-Host ('Logon sessions of the trial account now: ' + @(Get-CimInstance Win32_LoggedOnUser -ErrorAction Stop | Where-Object { $_.Antecedent.Name -eq 'AC-Grok-Qual' -and $_.Antecedent.Domain -eq $env:COMPUTERNAME }).Count) }
catch { Write-Host 'Logon sessions of the trial account now: UNKNOWN' }
Write-Host 'Nothing was changed. Paste these lines to the agent.'
