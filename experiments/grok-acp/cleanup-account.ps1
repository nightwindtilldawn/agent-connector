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
# A failed step does not stop the later ones. An inspection that fails is reported as unknown, never as absent.
# It changes no group and no permission, signs out no desktop, and removes nothing else: the test ledger,
# the review files and the client's logs stay, and the report says so.
param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'

# Run inventory.
$sid = 'REPLACE_WITH_THE_TRIAL_ACCOUNT_SID'
$name = 'AC-Grok-Qual'
$machine = 'REPLACE_WITH_THE_MACHINE_NAME'
$runFolder = 'AppData\Local\ACGrokTrial\run-01'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

function Stop-Unchanged([string]$why) {
  Write-Host ('Stopped: ' + $why)
  Write-Host 'Nothing was changed. Account cleanup is NOT complete. Paste these lines to the agent.'
  exit 1
}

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

# Processes owned by the account, and how many processes would not tell their owner.
function Get-TrialProcesses {
  $owned = @()
  $unreadable = 0
  if ($admin) {
    # One quick listing with owner names, then the SID of each candidate is read to confirm it.
    # A local account name maps to exactly one SID, and that pair was matched above.
    foreach ($listed in @(Get-Process -IncludeUserName)) {
      if (-not $listed.UserName) { $unreadable++; continue }
      if ($listed.UserName -ne ($machine + '\' + $name)) { continue }
      $answer = $null
      try {
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listed.Id) -ErrorAction Stop
        if ($process) { $answer = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop }
      } catch {}
      if ($answer -and $answer.ReturnValue -eq 0 -and $answer.Sid) { if ($answer.Sid -eq $sid) { $owned += $process } }
      else { $unreadable++ }
    }
  } else {
    # Without administrator rights (check only) every process is asked for its owner SID. Slow.
    foreach ($process in @(Get-CimInstance Win32_Process)) {
      $answer = $null
      try { $answer = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop } catch {}
      if ($answer -and $answer.ReturnValue -eq 0 -and $answer.Sid) { if ($answer.Sid -eq $sid) { $owned += $process } }
      else { $unreadable++ }
    }
  }
  [pscustomobject]@{ Owned = $owned; Unreadable = $unreadable }
}

function Get-TrialLogons {
  @(Get-CimInstance Win32_LoggedOnUser | Where-Object { $_.Antecedent.Name -eq $name -and $_.Antecedent.Domain -eq $machine }).Count
}

function Get-TrialProfile {
  $found = @(Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid })
  if ($found.Count -ne 1) { throw 'profile record' }
  $found[0]
}

# One reading of the three things that must be zero. -1 or $null means the inspection failed.
function Read-State {
  $state = [pscustomobject]@{ Processes = -1; Unreadable = -1; Logons = -1; Loaded = $null }
  try { $p = Get-TrialProcesses; $state.Processes = $p.Owned.Count; $state.Unreadable = $p.Unreadable } catch {}
  try { $state.Logons = Get-TrialLogons } catch {}
  try { $state.Loaded = [bool](Get-TrialProfile).Loaded } catch {}
  $state
}
# With no logon session of the account, a process that hides its owner cannot be the account's.
function Test-Quiet($state) { $state.Processes -eq 0 -and $state.Logons -eq 0 -and $state.Loaded -eq $false }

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
if ($console -and $console -eq ($machine + '\' + $name)) { Stop-Unchanged 'the trial account is the one signed in at the screen.' }
try { $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { $_.SID.Value }) } catch { Stop-Unchanged 'the Administrators group could not be read, so exclusive trial use is unconfirmed.' }
if ($admins -contains $sid) { Stop-Unchanged 'the account is an administrator, which the trial account never was.' }
try { $userDir = (Get-TrialProfile).LocalPath } catch { Stop-Unchanged 'the account profile record could not be read.' }
if ($userDir -ne "C:\Users\$name") { Stop-Unchanged 'the trial account profile is not where it was recorded.' }
$walk = $userDir
foreach ($part in $runFolder.Split('\')) {
  $walk = Join-Path $walk $part
  if ((Get-PathKind $walk) -ne 'folder') { Stop-Unchanged 'the trial run folder is missing, redirected or unreadable, so exclusive trial use is unconfirmed.' }
}
$run = $walk
try { $first = Get-TrialProcesses } catch { Stop-Unchanged 'the running processes could not be read.' }
foreach ($process in @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'")) {
  $answer = $null
  try { $answer = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop } catch {}
  if (-not $answer -or $answer.ReturnValue -ne 0 -or -not $answer.Sid) { Stop-Unchanged 'a desktop shell would not tell its owner, so exclusive trial use is unconfirmed.' }
  if ($answer.Sid -eq $sid) { Stop-Unchanged 'the account has a desktop of its own open. Sign it out yourself first.' }
}

# The sign-in file's place, checked folder by folder.
$loginFolder = $run
$loginPlace = 'folder'
foreach ($part in 'native-home', '.grok') {
  $loginFolder = Join-Path $loginFolder $part
  $loginPlace = Get-PathKind $loginFolder
  if ($loginPlace -ne 'folder') { break }
}
$login = Join-Path $loginFolder 'auth.json'
$loginKind = if ($loginPlace -eq 'folder') { Get-PathKind $login } elseif ($loginPlace -eq 'missing') { 'missing' } else { 'unknown' }

if ($CheckOnly) {
  $state = Read-State
  Write-Host ''
  Write-Host 'Check only. Nothing was changed.'
  Write-Host ('Administrator window:    ' + $admin + $(if (-not $admin) { '  (counts below may be partial)' }))
  Write-Host ('Machine and account:     match the run inventory')
  Write-Host ('Account enabled:         ' + $user.Enabled)
  Write-Host ('Processes as account:    ' + $(if ($state.Processes -lt 0) { 'UNKNOWN' } else { $state.Processes }) + '  (owner unreadable: ' + $state.Unreadable + ')')
  Write-Host ('Logon sessions:          ' + $(if ($state.Logons -lt 0) { 'UNKNOWN' } else { $state.Logons }))
  Write-Host ('Profile loaded:          ' + $(if ($null -eq $state.Loaded) { 'UNKNOWN' } else { $state.Loaded }))
  Write-Host ('Sign-in file:            ' + $loginKind)
  Write-Host ('Run folder CLOSED mark:  ' + (Get-PathKind (Join-Path $run 'CLOSED')))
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
  foreach ($process in (Get-TrialProcesses).Owned) {
    try {
      $again = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction Stop
      if ($again.ReturnValue -eq 0 -and $again.Sid -eq $sid) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop; $ended++ }
    } catch {}
  }
} catch {}

# 4. Zero logon sessions, zero processes and an unloaded profile. Windows can take a moment to release them.
$state = Read-State
for ($i = 0; $i -lt 15 -and -not (Test-Quiet $state); $i++) { Start-Sleep -Seconds 3; $state = Read-State }

# ---- Remove the sign-in file, only at a plain path, and mark the run closed. ----
$loginResult = switch ($loginKind) {
  'missing' { 'not found' }
  'file' { 'present' }
  'redirected' { 'LEFT IN PLACE: redirected path' }
  'folder' { 'LEFT IN PLACE: not a file' }
  default { 'UNKNOWN: could not be inspected' }
}
if ($loginKind -eq 'file') {
  try { Remove-Item -LiteralPath $login -Force } catch {}
  $loginResult = switch (Get-PathKind $login) { 'missing' { 'removed' } 'unknown' { 'UNKNOWN: could not be inspected after removal' } default { 'STILL PRESENT' } }
}
$mark = Join-Path $run 'CLOSED'
try { Set-Content -LiteralPath $mark -Value ('closed by cleanup ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) -Encoding ascii } catch {}
$closed = if ((Get-PathKind $mark) -eq 'file') { 'written' } else { 'NOT WRITTEN' }

# ---- Verify and report. Everything is read again. ----
$after = $null
try { $after = @(Get-LocalUser | Where-Object { $_.SID.Value -eq $sid })[0] } catch {}
$disabled = $after -and $after.Enabled -eq $false
$rotated = $after -and $after.PasswordLastSet -and (-not $before -or $after.PasswordLastSet -gt $before)

Write-Host ''
Write-Host ('Time (UTC):              ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss'))
Write-Host ('Machine and account:     matched the run inventory before any change')
Write-Host ('Account disabled:        ' + $(if (-not $after) { 'UNKNOWN' } else { [bool]$disabled }))
Write-Host ('Password replaced:       ' + $(if (-not $after) { 'UNKNOWN' } else { [bool]$rotated }))
Write-Host ('Processes ended:         ' + $ended)
Write-Host ('Processes as account:    ' + $(if ($state.Processes -lt 0) { 'UNKNOWN' } else { $state.Processes }) + '  (owner unreadable: ' + $state.Unreadable + ')')
Write-Host ('Logon sessions:          ' + $(if ($state.Logons -lt 0) { 'UNKNOWN' } else { $state.Logons }))
Write-Host ('Profile loaded:          ' + $(if ($null -eq $state.Loaded) { 'UNKNOWN' } else { $state.Loaded }))
Write-Host ('Sign-in file:            ' + $loginResult)
Write-Host ('Run folder CLOSED mark:  ' + $closed)
Write-Host ('Kept, still to retire:   test ledger, review files, client logs')
$signInGone = @('removed', 'not found') -contains $loginResult
if ($disabled -and $rotated -and (Test-Quiet $state) -and $signInGone -and ($closed -eq 'written')) {
  Write-Host 'Account cleanup finished. The kept items above still keep the whole cleanup open. Paste these lines to the agent.'
  exit 0
}
Write-Host 'Account cleanup is NOT complete. Paste these lines to the agent and do not run this again.'
exit 2
