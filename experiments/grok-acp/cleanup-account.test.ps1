# Regression tests for cleanup-account.ps1. They load only the script's functions, replace the ones that
# read the system, and change nothing outside a temporary folder of their own.
#   powershell -NoProfile -ExecutionPolicy Bypass -File experiments\grok-acp\cleanup-account.test.ps1
param([string]$Script = (Join-Path $PSScriptRoot 'cleanup-account.ps1'))
$ErrorActionPreference = 'Stop'

$tree = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)
foreach ($definition in $tree.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  . ([scriptblock]::Create($definition.Extent.Text))
}

# An invented inventory. Nothing here names a real account.
$sid = 'S-1-5-21-1-2-3-1001'
$name = 'Trial-Test'
$machine = 'TESTBOX'
$account = $machine + '\' + $name
$admin = $true
$other = 'S-1-5-18'

$script:failed = 0
function Check([string]$what, $actual, $expected) {
  $same = if ($null -eq $expected) { $null -eq $actual } else { ($null -ne $actual) -and ($actual.GetType() -eq $expected.GetType()) -and ($actual -ceq $expected) }
  if ($same) { Write-Host ('ok - ' + $what) }
  else { $script:failed++; Write-Host ('FAIL - ' + $what + ': got <' + $actual + '>, expected <' + $expected + '>') }
}
function Item([int]$id, [string]$processName, $userName) { [pscustomobject]@{ Id = $id; Name = $processName; UserName = $userName; Cim = $null } }

# The fakes read these.
$script:listed = @()
$script:owners = @{}
$script:logons = @()
$script:profiles = @()
$script:hive = $false
$script:throwList = $false
$script:throwLogons = $false
$script:throwProfiles = $false
function Get-ListedProcesses { if ($script:throwList) { throw 'listing failed' }; $script:listed }
function Get-OwnerSid($item) { $script:owners[$item.Id] }
function Get-LogonRecords { if ($script:throwLogons) { throw 'sessions failed' }; $script:logons }
function Get-ProfileRecords { if ($script:throwProfiles) { throw 'profile failed' }; $script:profiles }
function Test-HiveLoaded { $script:hive }
function Reset-Fakes {
  $script:listed = @((Item 0 'Idle' $null), (Item 4 'System' 'NT AUTHORITY\SYSTEM'), (Item 500 'svchost' 'NT AUTHORITY\SYSTEM'))
  $script:owners = @{}
  $script:logons = @()
  $script:profiles = @([pscustomobject]@{ Loaded = $false; LocalPath = 'C:\Users\Trial-Test' })
  $script:hive = $false
  $script:throwList = $false; $script:throwLogons = $false; $script:throwProfiles = $false
}

# ---- Profile state: unknown stays unknown. ----
Reset-Fakes
Check 'profile unloaded when the record and the registry both say so' (Get-ProfileLoaded) $false
$script:profiles = @([pscustomobject]@{ Loaded = $null })
Check 'a profile record without a loaded value is unknown, not unloaded' (Get-ProfileLoaded) $null
Check 'an unknown profile is not quiet' (Test-Quiet (Read-State)) $false
$script:profiles = @([pscustomobject]@{ Loaded = 'False' })
Check 'a loaded value that is not a boolean is unknown' (Get-ProfileLoaded) $null
$script:profiles = @()
Check 'no profile record is unknown' (Get-ProfileLoaded) $null
$script:profiles = @([pscustomobject]@{ Loaded = $false }, [pscustomobject]@{ Loaded = $false })
Check 'two profile records are unknown' (Get-ProfileLoaded) $null
Reset-Fakes; $script:throwProfiles = $true
Check 'a failed profile reading is unknown' (Get-ProfileLoaded) $null
Check 'a failed profile reading is not quiet' (Test-Quiet (Read-State)) $false
Reset-Fakes; $script:hive = $true
Check 'a loaded registry hive means loaded even when the record says unloaded' (Get-ProfileLoaded) $true
Reset-Fakes; $script:hive = $null
Check 'an unknown registry answer is unknown' (Get-ProfileLoaded) $null
Reset-Fakes; $script:profiles = @([pscustomobject]@{ Loaded = $true })
Check 'a loaded profile is loaded' (Get-ProfileLoaded) $true

# ---- Process ownership: an owner that is not established is never a zero. ----
Reset-Fakes
$state = Read-State
Check 'all owners established, none the account: zero processes' $state.Processes 0
Check 'all owners established: nothing unresolved' $state.Unresolved 0
Check 'the idle pseudo-process is not counted as unresolved' (Test-Quiet $state) $true

Reset-Fakes; $script:listed += (Item 700 'hidden' $null)
$state = Read-State
Check 'a process that will not tell its owner is unresolved' $state.Unresolved 1
Check 'zero owned with one unresolved is not quiet' (Test-Quiet $state) $false
Check 'the unresolved process is named in the report' $state.UnresolvedNames 'hidden 700'
Check 'zero owned with one unresolved is incomplete' (Get-Outcome $true $true $state 'removed' 'written') 'incomplete'

Reset-Fakes; $script:listed += (Item 700 'hidden' $null); $script:owners[700] = $other
Check 'a nameless process whose SID is read as another account is resolved' (Test-Quiet (Read-State)) $true

Reset-Fakes; $script:listed += (Item 710 'cmd' $account); $script:owners[710] = $sid
$state = Read-State
Check 'a process with the account name and SID is owned' $state.Processes 1
Check 'an owned process is not quiet' (Test-Quiet $state) $false

Reset-Fakes; $script:listed += (Item 711 'cmd' $account)
$state = Read-State
Check 'the account name with an unreadable SID is unresolved, not absent' $state.Unresolved 1
Check 'and it is not counted as owned either' $state.Processes 0
Check 'and it is not quiet' (Test-Quiet $state) $false

Reset-Fakes; $script:listed += (Item 712 'cmd' $account); $script:owners[712] = $other
Check 'the account name with another SID is not owned' (Read-State).Processes 0

Reset-Fakes; $script:listed += (Item 713 'cmd' $account); $script:owners[713] = 'gone'
Check 'a process that has ended is neither owned nor unresolved' (Test-Quiet (Read-State)) $true

Reset-Fakes; $script:listed += (Item 714 'other' 'TESTBOX\Someone-Else'); $script:owners[714] = $sid
Check 'a process listed under another owner name is not asked again' (Read-State).Processes 0

Reset-Fakes; $script:throwList = $true
$state = Read-State
Check 'a failed process listing leaves the count unknown' $state.Processes $null
Check 'a failed process listing leaves unresolved unknown' $state.Unresolved $null
Check 'a failed process listing is not quiet' (Test-Quiet $state) $false
Check 'a failed process listing prints UNKNOWN' (Show-Count $state.Processes) 'UNKNOWN'

# ---- Logon sessions. ----
Reset-Fakes; $script:logons = @(1)
Check 'one logon session is not quiet' (Test-Quiet (Read-State)) $false
Reset-Fakes; $script:throwLogons = $true
$state = Read-State
Check 'a failed session reading is unknown' $state.Logons $null
Check 'a failed session reading is not quiet' (Test-Quiet $state) $false

# ---- Test-Quiet takes only established values. ----
function State($processes, $unresolved, $logons, $loaded) { [pscustomobject]@{ Processes = $processes; Unresolved = $unresolved; UnresolvedNames = ''; Logons = $logons; Loaded = $loaded } }
Check 'quiet: all zero and unloaded' (Test-Quiet (State 0 0 0 $false)) $true
Check 'not quiet: loaded' (Test-Quiet (State 0 0 0 $true)) $false
Check 'not quiet: loaded unknown' (Test-Quiet (State 0 0 0 $null)) $false
Check 'not quiet: processes unknown' (Test-Quiet (State $null 0 0 $false)) $false
Check 'not quiet: unresolved unknown' (Test-Quiet (State 0 $null 0 $false)) $false
Check 'not quiet: logons unknown' (Test-Quiet (State 0 0 $null $false)) $false
Check 'not quiet: a string zero is not a count' (Test-Quiet (State '0' 0 0 $false)) $false
Check 'not quiet: a string False is not a flag' (Test-Quiet (State 0 0 0 'False')) $false

# ---- Outcome. ----
$quiet = State 0 0 0 $false
Check 'finished when everything is established' (Get-Outcome $true $true $quiet 'removed' 'written') 'finished'
Check 'finished when the sign-in file was never there' (Get-Outcome $true $true $quiet 'not found' 'written') 'finished'
Check 'incomplete: not disabled' (Get-Outcome $false $true $quiet 'removed' 'written') 'incomplete'
Check 'incomplete: disabled unknown' (Get-Outcome $null $true $quiet 'removed' 'written') 'incomplete'
Check 'incomplete: password not replaced' (Get-Outcome $true $false $quiet 'removed' 'written') 'incomplete'
Check 'incomplete: password change unknown' (Get-Outcome $true $null $quiet 'removed' 'written') 'incomplete'
Check 'incomplete: sign-in file still present' (Get-Outcome $true $true $quiet 'STILL PRESENT' 'written') 'incomplete'
Check 'incomplete: sign-in file unknown' (Get-Outcome $true $true $quiet 'UNKNOWN: could not be inspected' 'written') 'incomplete'
Check 'incomplete: mark not written' (Get-Outcome $true $true $quiet 'removed' 'NOT WRITTEN: the write failed') 'incomplete'
Check 'incomplete: profile unknown' (Get-Outcome $true $true (State 0 0 0 $null) 'removed' 'written') 'incomplete'

# ---- The CLOSED mark and path kinds, in a temporary folder. ----
$work = Join-Path ([IO.Path]::GetTempPath()) ('cleanup-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  $mark = Join-Path $work 'CLOSED'
  Check 'path kind: missing' (Get-PathKind $mark) 'missing'
  Check 'path kind: folder' (Get-PathKind $work) 'folder'
  Check 'path kind: missing parent' (Get-PathKind (Join-Path $work 'none\CLOSED')) 'missing'

  Check 'mark written where none was' (Write-ClosedMark $mark) 'written'
  $first = [IO.File]::ReadAllText($mark)
  Check 'the mark holds the new text' ($first -like 'closed by cleanup *') $true
  Check 'path kind: file' (Get-PathKind $mark) 'file'

  [IO.File]::WriteAllText($mark, 'left by something else')
  Check 'an existing mark is written anew' (Write-ClosedMark $mark) 'written'
  $second = [IO.File]::ReadAllText($mark)
  Check 'the old contents are replaced' ($second -like 'closed by cleanup *') $true
  Check 'each writing has its own contents' ($second -cne $first) $true

  [IO.File]::WriteAllText($mark, 'left by something else')
  [IO.File]::SetAttributes($mark, [IO.FileAttributes]::ReadOnly)
  Check 'an existing mark that cannot be written is not accepted' (Write-ClosedMark $mark) 'NOT WRITTEN: the write failed'
  Check 'and its old contents are still there' ([IO.File]::ReadAllText($mark)) 'left by something else'
  [IO.File]::SetAttributes($mark, [IO.FileAttributes]::Normal)

  $folderMark = Join-Path $work 'AS-FOLDER'
  New-Item -ItemType Directory -Path $folderMark | Out-Null
  Check 'a folder in the mark''s place is not accepted' (Write-ClosedMark $folderMark) 'NOT WRITTEN: the place is folder'

  $real = Join-Path $work 'real'
  New-Item -ItemType Directory -Path $real | Out-Null
  $link = Join-Path $work 'link'
  cmd /c ('mklink /J "' + $link + '" "' + $real + '"') | Out-Null
  Check 'path kind: redirected' (Get-PathKind $link) 'redirected'
  Check 'a redirected place for the mark is not accepted' (Write-ClosedMark $link) 'NOT WRITTEN: the place is redirected'
  cmd /c ('rmdir "' + $link + '"') | Out-Null

  # A reading that fails after a successful write must not count as written.
  $plain = Join-Path $work 'CLOSED-2'
  $realKind = ${function:Get-PathKind}
  $script:kindCalls = 0
  function Get-PathKind([string]$path) { $script:kindCalls++; if ($script:kindCalls -ge 2) { 'unknown' } else { & $realKind $path } }
  Check 'a mark that cannot be inspected after writing is not accepted' (Write-ClosedMark $plain) 'NOT WRITTEN: the contents are not the ones just written'
  Set-Item function:Get-PathKind $realKind

  # ---- The sign-in file is read when it is removed and again before the report, never from an earlier reading. ----
  $run = Join-Path $work 'run'
  $place = Join-Path $run 'native-home\.grok'
  $signIn = Join-Path $place 'auth.json'
  Check 'sign-in: no run folders yet' (Get-SignInKind $run) 'missing'
  Check 'sign-in: nothing to remove' (Remove-SignIn $run) 'not found'
  New-Item -ItemType Directory -Path $place | Out-Null
  $early = Get-SignInKind $run
  Check 'sign-in: missing at the early reading' $early 'missing'
  # The file appears after the early reading, as when the client writes it during shutdown.
  [IO.File]::WriteAllText($signIn, 'x')
  Check 'sign-in: a file that appeared after the early reading is removed' (Remove-SignIn $run) 'removed'
  Check 'sign-in: and it is gone' (Test-Path -LiteralPath $signIn) $false
  Check 'sign-in: absent at the final check keeps removed' (Confirm-SignIn 'removed' $run) 'removed'
  Check 'sign-in: absent at the final check keeps not found' (Confirm-SignIn 'not found' $run) 'not found'
  # It appears again between the removal and the report.
  [IO.File]::WriteAllText($signIn, 'x')
  $again = Confirm-SignIn 'not found' $run
  Check 'sign-in: present at the final check is not absence' $again 'PRESENT AGAIN at the final check'
  Check 'sign-in: present at the final check keeps cleanup incomplete' (Get-Outcome $true $true $quiet $again 'written') 'incomplete'
  Check 'sign-in: a result that is not absence is passed on unchanged' (Confirm-SignIn 'STILL PRESENT' $run) 'STILL PRESENT'
  # Held open without sharing deletion: the removal fails and says so.
  $held = [IO.File]::Open($signIn, 'Open', 'Read', 'Read')
  try { Check 'sign-in: a file that cannot be deleted is still present' (Remove-SignIn $run) 'STILL PRESENT' } finally { $held.Dispose() }
  Check 'sign-in: removed once released' (Remove-SignIn $run) 'removed'
  # An uncertain reading is never absence.
  Set-Item function:Get-PathKind { param([string]$path) 'unknown' }
  $uncertain = Confirm-SignIn 'removed' $run
  Check 'sign-in: an uncertain final reading is unknown' $uncertain 'UNKNOWN: could not be inspected at the final check'
  Check 'sign-in: an uncertain final reading keeps cleanup incomplete' (Get-Outcome $true $true $quiet $uncertain 'written') 'incomplete'
  Check 'sign-in: an uncertain reading removes nothing' (Remove-SignIn $run) 'UNKNOWN: could not be inspected'
  Set-Item function:Get-PathKind $realKind
  # Not a plain file.
  New-Item -ItemType Directory -Path $signIn | Out-Null
  Check 'sign-in: a folder in its place is left' (Remove-SignIn $run) 'LEFT IN PLACE: not a file'
  Check 'sign-in: the folder is still there' (Test-Path -LiteralPath $signIn) $true
} finally {
  Get-ChildItem -LiteralPath $work -Force -Recurse | ForEach-Object { try { $_.Attributes = 'Normal' } catch {} }
  Remove-Item -LiteralPath $work -Recurse -Force
}

Write-Host ''
if ($script:failed) { Write-Host ($script:failed.ToString() + ' test(s) failed'); exit 1 }
Write-Host 'all cleanup-account tests passed'
exit 0
