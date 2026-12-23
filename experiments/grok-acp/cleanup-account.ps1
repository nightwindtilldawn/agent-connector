# Cleanup for the supervised Grok trial. Run once, in an administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File C:\AgentConnectorTrial-02\cleanup-account.ps1
#
# It acts only on the one trial account, matched by its SID and name together. In order:
#   1. ends whatever still runs as that account (the trial window),
#   2. removes the trial's sign-in file and marks the run folder closed,
#   3. replaces the account's password with a random value that is never shown or kept,
#   4. disables the account,
#   5. prints what it found. It prints no secret.
# A step that fails does not stop the later ones. It removes nothing else: the test ledger,
# the review files and the client's logs stay.
$ErrorActionPreference = 'Stop'
$sid = 'REPLACE_WITH_THE_TRIAL_ACCOUNT_SID'
$name = 'AC-Grok-Qual'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host 'Stopped: this window is not an administrator PowerShell. Nothing changed.'; exit 1 }

# The account must be the recorded one: same SID, same name, a local account, its profile where it was recorded.
$user = @(Get-LocalUser | Where-Object { $_.SID.Value -eq $sid })
if ($user.Count -ne 1 -or $user[0].Name -ne $name -or $user[0].PrincipalSource -ne 'Local') { Write-Host 'Stopped: the trial account was not found with its recorded SID and name. Nothing changed.'; exit 1 }
$user = $user[0]
if ($user.SID.Value -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { Write-Host 'Stopped: this window runs as the trial account itself. Nothing changed.'; exit 1 }
$userDir = (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }).LocalPath
if ($userDir -ne "C:\Users\$name") { Write-Host 'Stopped: the trial account profile is not where it was recorded. Nothing changed.'; exit 1 }

function Count-TrialProcesses {
  $n = 0
  foreach ($p in Get-CimInstance Win32_Process) {
    try { if ((Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop).Sid -eq $sid) { $n++ } } catch {}
  }
  $n
}

# 1. Processes of that account only, matched by owner SID, never by program name.
$ended = 0
try {
  foreach ($p in Get-CimInstance Win32_Process) {
    $owner = $null
    try { $owner = (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop).Sid } catch {}
    if ($owner -eq $sid) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $ended++ } catch {} }
  }
  Start-Sleep -Seconds 2
} catch {}
$left = -1
try { $left = Count-TrialProcesses } catch {}

# 2. The sign-in file. Every folder from the profile down must be a real folder, and the file a plain file.
$run = Join-Path $userDir 'AppData\Local\ACGrokTrial\run-01'
$loginResult = 'FAILED'
$closed = 'FAILED'
try {
  $plainPath = $true
  $walk = $userDir
  foreach ($part in 'AppData', 'Local', 'ACGrokTrial', 'run-01') {
    $walk = Join-Path $walk $part
    $dir = Get-Item -LiteralPath $walk -Force -ErrorAction SilentlyContinue
    if (-not $dir -or -not $dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $plainPath = $false; break }
  }
  if (-not $plainPath) {
    $loginResult = 'LEFT IN PLACE: the run folder is missing or redirected'
    $closed = 'not written: the run folder is missing or redirected'
  } else {
    $loginResult = 'not found'
    $walk = $run
    foreach ($part in 'native-home', '.grok') {
      $walk = Join-Path $walk $part
      $dir = Get-Item -LiteralPath $walk -Force -ErrorAction SilentlyContinue
      if (-not $dir) { $walk = $null; break }
      if (-not $dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $loginResult = 'LEFT IN PLACE: redirected or unexpected path'; $walk = $null; break }
    }
    if ($walk) {
      $login = Join-Path $walk 'auth.json'
      $item = Get-Item -LiteralPath $login -Force -ErrorAction SilentlyContinue
      if ($item) {
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $loginResult = 'LEFT IN PLACE: not a plain file' }
        else {
          Remove-Item -LiteralPath $login -Force
          $loginResult = if (Test-Path -LiteralPath $login) { 'STILL PRESENT' } else { 'removed' }
        }
      }
    }
    Set-Content -LiteralPath (Join-Path $run 'CLOSED') -Value ('closed by cleanup ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) -Encoding ascii
    $closed = 'written'
  }
} catch { if ($loginResult -eq 'not found') { $loginResult = 'FAILED' } }

# 3. A random password, built in memory and never shown, saved or passed on a command line.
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

# 4. Disable, whatever happened above, then read everything back.
try { Disable-LocalUser -SID $user.SID } catch {}
$after = Get-LocalUser | Where-Object { $_.SID.Value -eq $sid }
$rotated = $after.PasswordLastSet -and (-not $before -or $after.PasswordLastSet -gt $before)

Write-Host ''
Write-Host ('Time (UTC):              ' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss'))
Write-Host ('Account:                 ' + $after.Name)
Write-Host ('Processes ended:         ' + $ended + ', still running: ' + $(if ($left -lt 0) { 'UNKNOWN' } else { $left }))
Write-Host ('Sign-in file:            ' + $loginResult)
Write-Host ('Run folder CLOSED mark:  ' + $closed)
Write-Host ('Password replaced:       ' + [bool]$rotated)
Write-Host ('Account enabled:         ' + $after.Enabled)
$signInGone = @('removed', 'not found') -contains $loginResult
if (($left -eq 0) -and $signInGone -and ($closed -eq 'written') -and $rotated -and (-not $after.Enabled)) {
  Write-Host 'Account cleanup finished. Paste these lines to the agent.'
} else {
  Write-Host 'Account cleanup is NOT complete. Paste these lines to the agent and do not run this again.'
}
