# Retires the Windows account of the supervised Grok trial. It follows "Mandatory cleanup on every exit"
# in experiments/grok-acp/supervised-native.md: the items "Retire Windows access", the sign-in file part of
# "Remove artifacts", and "Verify and report" for those two. Stopping the test engine and revoking the
# provider sign-in are separate items and come first.
#
# Run once, in an administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File C:\AgentConnectorTrial-02\cleanup-account.ps1
# To look without changing anything:
#   powershell -ExecutionPolicy Bypass -File C:\AgentConnectorTrial-02\cleanup-account.ps1 -CheckOnly
#
# Before any change it matches the live account against the run inventory: machine, SID, name, profile and
# exclusive use as the trial account. On any mismatch or failed inspection it changes nothing.
# Then, in the checklist's order:
#   1. disables the account by its verified SID,
#   2. replaces its password with a random value that is never shown, saved or passed on a command line,
#   3. ends the processes that run as that account, matched by owner SID and never by program name,
#   4. waits for zero logon sessions, zero processes and an unloaded profile,
#   5. removes the trial's sign-in file and marks the run folder closed,
#   6. reads everything back and reports. It prints no secret.
# A failed step does not stop the later ones. A reading that fails stays unknown: it is never taken as
# absent, zero or unloaded, and anything unknown keeps the result incomplete.
# It changes no group and no permission, signs out no desktop, and removes nothing else: the test ledger,
# the review files and the client's logs stay, and the report says so.
# Tests: experiments/grok-acp/cleanup-account.test.ps1, run by test/grok-trial-cleanup.test.ts.
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'

# Run inventory.
$sid = 'REPLACE_WITH_THE_TRIAL_ACCOUNT_SID'
$name = 'AC-Grok-Qual'
$machine = 'REPLACE_WITH_THE_MACHINE_NAME'
$runFolder = 'AppData\Local\ACGrokTrial\run-01'
$account = $machine + '\' + $name

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

function Stop-Unchanged([string]$why) {
  Write-Host ('Stopped: ' + $why)
  Write-Host 'Nothing was changed. Account cleanup is NOT complete. Paste these lines to the agent.'
  exit 1
}

# ---- Readers of the system. Each is small, and the tests replace them. ----

# Every process with its ID, name and, in an administrator window, its owner's name.
function Get-ListedProcesses {
  if ($admin) { return @(Get-Process -IncludeUserName | ForEach-Object { [pscustomobject]@{ Id = [int]$_.Id; Name = $_.ProcessName; UserName = $_.UserName; Cim = $null } }) }
  @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Name = $_.Name; UserName = $null; Cim = $_ } })
}

# The owner SID of one listed process, 'gone' if it has ended, or $null when Windows will not say.
function Get-OwnerSid($item) {
  try {
    $process = $item.Cim
    if (-not $process) {
      $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $item.Id) -ErrorAction Stop
      if (-not $process) { return 'gone' }
    }
    $answer = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
    if ($answer.ReturnValue -eq 0 -and $answer.Sid) { return [string]$answer.Sid }
  } catch {}
  $null
}

function Get-LogonRecords { @(Get-CimInstance Win32_LoggedOnUser | Where-Object { $_.Antecedent.Name -eq $name -and $_.Antecedent.Domain -eq $machine }) }
function Get-ProfileRecords { @(Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }) }
function Test-HiveLoaded { Test-Path -LiteralPath ('Registry::HKEY_USERS\' + $sid) }

# ---- Decisions. No reading of the system below this line except through the readers above. ----

# missing | file | folder | redirected | unknown. Only a clean "not found" answer counts as missing.
function Get-PathKind([string]$path) {
  try { $attributes = [IO.File]::GetAttributes($path) }
  catch {
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]) { return 'missing' }
    return 'unknown'
  }
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return 'redirected' }
  if ($attributes -band [IO.FileAttributes]::Directory) { return 'folder' }
  return 'file'
}

# Processes owned by the account, and the processes whose owner could not be established.
# A process is left out only on a positive answer: it has ended, its owner has another name, or its owner
# SID was read and is another one. The idle pseudo-process (ID 0) has no owner and is not a process.
function Get-TrialProcesses {
  $owned = @()
  $unresolved = @()
  foreach ($item in @(Get-ListedProcesses)) {
    if ($item.Id -eq 0) { continue }
    if ($item.UserName -and $item.UserName -ne $account) { continue }
    $owner = Get-OwnerSid $item
    if ($owner -eq 'gone') { continue }
    if (-not $owner) { $unresolved += $item; continue }
    if ($owner -eq $sid) { $owned += $item }
  }
  [pscustomobject]@{ Owned = $owned; Unresolved = $unresolved }
}

# $true, $false, or $null when it cannot be established. Unloaded needs both the profile record and the
# registry to say so.
function Get-ProfileLoaded {
  try {
    $found = @(Get-ProfileRecords)
    if ($found.Count -ne 1) { return $null }
    $recorded = $found[0].Loaded
    if ($recorded -isnot [bool]) { return $null }
    $hive = Test-HiveLoaded
    if ($hive -isnot [bool]) { return $null }
    return ($recorded -or $hive)
  } catch { return $null }
}

# One reading of the things that must be zero. $null means that reading failed.
function Read-State {
  $state = [pscustomobject]@{ Processes = $null; Unresolved = $null; UnresolvedNames = ''; Logons = $null; Loaded = $null }
  try {
    $found = Get-TrialProcesses
    $state.Processes = [int]@($found.Owned).Count
    $state.Unresolved = [int]@($found.Unresolved).Count
    $state.UnresolvedNames = (@($found.Unresolved) | Select-Object -First 8 | ForEach-Object { $_.Name + ' ' + $_.Id }) -join ', '
  } catch { $state.Processes = $null; $state.Unresolved = $null }
  try { $state.Logons = [int]@(Get-LogonRecords).Count } catch { $state.Logons = $null }
  $state.Loaded = Get-ProfileLoaded
  $state
}

# Zero owned processes with every other process's owner established, zero logon sessions, profile unloaded.
function Test-Quiet($state) {
  ($state.Processes -is [int]) -and ($state.Processes -eq 0) -and
  ($state.Unresolved -is [int]) -and ($state.Unresolved -eq 0) -and
  ($state.Logons -is [int]) -and ($state.Logons -eq 0) -and
  ($state.Loaded -is [bool]) -and ($state.Loaded -eq $false)
}

# Writes the mark anew and reads it back. 'written' only when this call created the contents that are there.
function Write-ClosedMark([string]$path) {
  $kind = Get-PathKind $path
  if ($kind -ne 'missing' -and $kind -ne 'file') { return 'NOT WRITTEN: the place is ' + $kind }
  $text = 'closed by cleanup ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + ' ' + [guid]::NewGuid().ToString()
  try { [IO.File]::WriteAllText($path, $text, [Text.Encoding]::ASCII) } catch { return 'NOT WRITTEN: the write failed' }
  try { $back = [IO.File]::ReadAllText($path, [Text.Encoding]::ASCII) } catch { return 'NOT WRITTEN: it could not be read back' }
  if ((Get-PathKind $path) -ne 'file' -or $back -cne $text) { return 'NOT WRITTEN: the contents are not the ones just written' }
  'written'
}

function Show-Count($value) { if ($value -is [int]) { [string]$value } else { 'UNKNOWN' } }
function Show-Flag($value) { if ($value -is [bool]) { [string]$value } else { 'UNKNOWN' } }

# 'finished' only when every item was established. Anything false or unknown is 'incomplete'.
function Get-Outcome($disabled, $rotated, $state, [string]$loginResult, [string]$closed) {
  $signInGone = @('removed', 'not found') -contains $loginResult
  if (($disabled -is [bool]) -and $disabled -and ($rotated -is [bool]) -and $rotated -and (Test-Quiet $state) -and $signInGone -and ($closed -ceq 'written')) { return 'finished' }
  'incomplete'
}

# Where the sign-in file is now. Every folder on the way is read again, never taken from an earlier reading.
# missing | file | folder | redirected | unknown.
function Get-SignInKind([string]$run) {
  $walk = $run
  foreach ($part in 'native-home', '.grok') {
    $walk = Join-Path $walk $part
    $kind = Get-PathKind $walk
    if ($kind -eq 'missing') { return 'missing' }
    if ($kind -ne 'folder') { return 'unknown' }
  }
  Get-PathKind (Join-Path $walk 'auth.json')
}

# Removes the sign-in file as it is found now, after shutdown. Only a plain file at a plain path is removed.
function Remove-SignIn([string]$run) {
  switch (Get-SignInKind $run) {
    'missing' { return 'not found' }
    'redirected' { return 'LEFT IN PLACE: redirected path' }
    'folder' { return 'LEFT IN PLACE: not a file' }
    'unknown' { return 'UNKNOWN: could not be inspected' }
  }
  # Not Remove-Item: on the trial's file, which carries its own permission list, it was refused where this was not.
  try { [IO.File]::Delete((Join-Path $run 'native-home\.grok\auth.json')) } catch {}
  switch (Get-SignInKind $run) {
    'missing' { return 'removed' }
    'unknown' { return 'UNKNOWN: could not be inspected after removal' }
  }
  'STILL PRESENT'
}

# The last reading before the report. Only a file that is absent now keeps a result that counts as gone.
function Confirm-SignIn([string]$result, [string]$run) {
  if (@('removed', 'not found') -notcontains $result) { return $result }
  switch (Get-SignInKind $run) {
    'missing' { return $result }
    'unknown' { return 'UNKNOWN: could not be inspected at the final check' }
  }
  'PRESENT AGAIN at the final check'
}

# ---- Match the live account against the inventory. Nothing is changed in this part. ----
if (-not $admin -and -not $CheckOnly) { Stop-Unchanged 'this window is not an administrator PowerShell.' }

if ($env:COMPUTERNAME -ne $machine) { Stop-Unchanged 'this is not the recorded machine.' }
try { $user = @(Get-LocalUser | Where-Object { $_.SID.Value -eq $sid }) } catch { Stop-Unchanged 'the local accounts could not be read.' }
if ($user.Count -ne 1 -or $user[0].Name -ne $name -or $user[0].PrincipalSource -ne 'Local') { Stop-Unchanged 'the trial account was not found with its recorded SID and name.' }
$user = $user[0]
# The account must belong to this machine's own account database.
try { $builtIn = @(Get-LocalUser | Where-Object { $_.SID.Value -like 'S-1-5-21-*-500' }) } catch { $builtIn = @() }
if ($builtIn.Count -ne 1 -or $builtIn[0].SID.AccountDomainSid.Value -ne $user.SID.AccountDomainSid.Value) { Stop-Unchanged 'the account SID does not belong to this machine.' }

# Exclusive use as the trial account: not the person at this window or at the screen, no desktop of its own,
# no administrator rights, and a profile that holds the trial run.
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -eq $sid) { Stop-Unchanged 'this window runs as the trial account itself.' }
try { $console = (Get-CimInstance Win32_ComputerSystem).UserName } catch { Stop-Unchanged 'the signed-in user could not be read.' }
if ($console -and $console -eq $account) { Stop-Unchanged 'the trial account is the one signed in at the screen.' }
try { $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { $_.SID.Value }) } catch { Stop-Unchanged 'the Administrators group could not be read, so exclusive trial use is unconfirmed.' }
if ($admins -contains $sid) { Stop-Unchanged 'the account is an administrator, which the trial account never was.' }
try { $records = @(Get-ProfileRecords) } catch { Stop-Unchanged 'the account profile record could not be read.' }
if ($records.Count -ne 1) { Stop-Unchanged 'the account profile record could not be read.' }
$userDir = $records[0].LocalPath
if ($userDir -ne "C:\Users\$name") { Stop-Unchanged 'the trial account profile is not where it was recorded.' }
$walk = $userDir
foreach ($part in $runFolder.Split('\')) {
  $walk = Join-Path $walk $part
  if ((Get-PathKind $walk) -ne 'folder') { Stop-Unchanged 'the trial run folder is missing, redirected or unreadable, so exclusive trial use is unconfirmed.' }
}
$run = $walk
try { $shells = @(Get-ListedProcesses | Where-Object { $_.Name -like 'explorer*' }) } catch { Stop-Unchanged 'the running processes could not be read.' }
foreach ($shell in $shells) {
  $owner = Get-OwnerSid $shell
  if ($owner -eq 'gone') { continue }
  if (-not $owner) { Stop-Unchanged 'a desktop shell would not tell its owner, so exclusive trial use is unconfirmed.' }
  if ($owner -eq $sid) { Stop-Unchanged 'the account has a desktop of its own open. Sign it out yourself first.' }
}

# What the sign-in file looks like before anything is changed. Shown by -CheckOnly; the removal reads it again.
$loginKind = Get-SignInKind $run
$mark = Join-Path $run 'CLOSED'

function Write-StateLines($state) {
  Write-Host ('Processes as account:    ' + (Show-Count $state.Processes))
  Write-Host ('Owner not established:   ' + (Show-Count $state.Unresolved) + $(if ($state.UnresolvedNames) { '  (' + $state.UnresolvedNames + ')' }))
  Write-Host ('Logon sessions:          ' + (Show-Count $state.Logons))
  Write-Host ('Profile loaded:          ' + (Show-Flag $state.Loaded))
}

if ($CheckOnly) {
  $state = Read-State
  Write-Host ''
  Write-Host 'Check only. Nothing was changed.'
  Write-Host ('Administrator window:    ' + $admin)
  Write-Host ('Machine and account:     match the run inventory')
  Write-Host ('Account enabled:         ' + $user.Enabled)
  Write-StateLines $state
  Write-Host ('Sign-in file:            ' + $loginKind)
  Write-Host ('Run folder CLOSED mark:  ' + (Get-PathKind $mark))
  exit 0
}

# ---- Retire Windows access. ----
# 1. Disable by the verified SID.
try { Disable-LocalUser -SID $user.SID } catch {}

# 2. A distinct random password, built in memory.
$before = $user.PasswordLastSet
$bytes = New-Object byte[] 48
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$secret = New-Object Security.SecureString
try {
  $rng.GetBytes($bytes)
  foreach ($b in $bytes) { $secret.AppendChar([char](33 + ($b % 94))) }
  # Make sure Windows password rules are met whatever the draw was.
  foreach ($c in 'A', 'a', '7', '#') { $secret.AppendChar([char]$c) }
  $secret.MakeReadOnly()
  Set-LocalUser -SID $user.SID -Password $secret
} catch {} finally {
  [Array]::Clear($bytes, 0, $bytes.Length)
  $secret.Dispose()
  $rng.Dispose()
}

# 3. End the account's own processes. The owner is read again for each one just before it is ended.
$ended = 0
try {
  foreach ($item in (Get-TrialProcesses).Owned) {
    try { if ((Get-OwnerSid $item) -eq $sid) { Stop-Process -Id $item.Id -Force -ErrorAction Stop; $ended++ } } catch {}
  }
} catch {}

# 4. Zero logon sessions, zero processes and an unloaded profile. Windows can take a moment to release them.
$state = Read-State
for ($i = 0; $i -lt 15 -and -not (Test-Quiet $state); $i++) { Start-Sleep -Seconds 3; $state = Read-State }

# ---- Remove the sign-in file as it is now, after shutdown, only at a plain path, and mark the run closed. ----
$loginResult = Remove-SignIn $run
$closed = Write-ClosedMark $mark

# ---- Verify and report. Everything is read again. ----
$after = $null
try { $found = @(Get-LocalUser | Where-Object { $_.SID.Value -eq $sid }); if ($found.Count -eq 1) { $after = $found[0] } } catch {}
$loginResult = Confirm-SignIn $loginResult $run
$disabled = $null
$rotated = $null
if ($after) {
  if ($after.Enabled -is [bool]) { $disabled = -not $after.Enabled }
  if ($after.PasswordLastSet -is [datetime]) { $rotated = (-not $before) -or ($after.PasswordLastSet -gt $before) }
}

Write-Host ''
Write-Host ('Time (UTC):              ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss'))
Write-Host ('Machine and account:     matched the run inventory before any change')
Write-Host ('Account disabled:        ' + (Show-Flag $disabled))
Write-Host ('Password replaced:       ' + (Show-Flag $rotated))
Write-Host ('Processes ended:         ' + $ended)
Write-StateLines $state
Write-Host ('Sign-in file:            ' + $loginResult)
Write-Host ('Run folder CLOSED mark:  ' + $closed)
Write-Host ('Kept, still to retire:   test ledger, review files, client logs')
if ((Get-Outcome $disabled $rotated $state $loginResult $closed) -eq 'finished') {
  Write-Host 'Account cleanup finished. The kept items above still keep the whole cleanup open. Paste these lines to the agent.'
  exit 0
}
Write-Host 'Account cleanup is NOT complete. Paste these lines to the agent and do not run this again.'
exit 2
