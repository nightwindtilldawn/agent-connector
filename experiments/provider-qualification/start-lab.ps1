#requires -Version 7.2
# Normal user only. No automatic restore, credentials, provider execution or NIC support.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId,
    [Parameter(Mandatory)][guid]$MachineId,
    [Parameter(Mandatory)][guid]$SnapshotId,
    [Parameter(Mandatory)][guid]$LeafId,
    [Parameter(Mandatory)][ValidateSet('Inspect','WindowsSetup','Controls','Provider')][string]$Purpose,
    [string]$IsoSha256,
    [switch]$Launch
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
if ($SnapshotId -eq [guid]::Empty -or $LeafId -eq [guid]::Empty) { throw 'Supply IDs from the approved restore record' }
if ($Purpose -eq 'Inspect' -and ($Launch -or $IsoSha256)) { throw 'Inspection cannot attach or boot' }
if ($Purpose -eq 'WindowsSetup') {
    if ($IsoSha256 -ne 'BC3F24086EBADC94489066B5AD78089E2CF5C3491E90E790BB81A2B199C10E38') {
        throw 'Expected the pinned Windows evaluation'
    }
}
if ($Purpose -eq 'Provider' -and !$IsoSha256) { throw 'Missing reviewed provider media digest' }
if (([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run unprivileged' }
if (Get-Process -Name VBoxSVC,VirtualBox,VirtualBoxVM,VBoxHeadless -ErrorAction SilentlyContinue) {
    throw 'Wait for prior VirtualBox processes to exit normally'
}
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
$machine = Join-Path $root "Qualification-$LabId"
$tool = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe'
$previous = $env:VBOX_USER_HOME
$media = $null
try {
    $env:VBOX_USER_HOME = Join-Path $root 'control'
    Assert-LabPath (Split-Path -Parent $root)
    Assert-LabPath $root
    if ($IsoSha256) { $media = Open-LabIso $machine $IsoSha256 }
    $sample = & "$PSHOME/pwsh.exe" -NoProfile -NonInteractive -File "$PSScriptRoot/host.ps1"
    if ($LASTEXITCODE -ne 0) { throw 'Host preflight held or failed. Check host.ps1 locally.' }
    $capacity = $sample | ConvertFrom-Json
    if ($capacity.GuestMiB -ne 4096 -or $capacity.ResourceHolds.Count -or $capacity.Samples.Count -ne 6) {
        throw 'Full-size host preflight required'
    }
    $ids = @{ LabId=$LabId; MachineId=$MachineId; SnapshotId=$SnapshotId }
    $check = "$PSScriptRoot/check-hardware.ps1"
    $pre = & $check @ids
    if ($pre.Phase -ne 'Fresh' -or $pre.LeafId -ne $LeafId) { throw 'Restore identity mismatch' }
    Assert-LabPurpose $pre.Checkpoint $Purpose $IsoSha256
    $record = Read-LabRecord $root restores $LeafId
    foreach ($key in 'Phase','MachineId','SnapshotId','Checkpoint','LeafId','Invariant') {
        if ([string]$record.$key -cne [string]$pre.$key) { throw "Unexpected change since restore ($key)" }
    }
    if (Test-Path -LiteralPath (Join-Path $root "attempts\$LeafId.json")) { throw 'Leaf already used' }
    if ($Purpose -eq 'Inspect') { return $pre }
    Assert-LabBaseline $root $pre
    $approval = Read-LabRecord $root admissions $LeafId
    Assert-LabAdmission $approval $pre $Purpose $IsoSha256
    if (!$Launch) { return $pre }
    Write-LabRecord $root attempts ([ordered]@{
        Utc=[DateTime]::UtcNow.ToString('o'); MachineId=$MachineId; SnapshotId=$SnapshotId
        LeafId=$LeafId; Purpose=$Purpose; IsoSha256=$IsoSha256; Invariant=$pre.Invariant
        Checkpoint=$pre.Checkpoint; ReviewRef=$approval.ReviewRef
        Kind='Launch'; OwnerDecisionRef=$approval.OwnerDecisionRef
    })
    if ($media) {
        & $tool storageattach "$MachineId" --storagectl=SATA --port=1 --device=0 --type=dvddrive --passthrough=off "--medium=$($media.Name)"
        if ($LASTEXITCODE) { throw 'Attachment failed' }
        $post = & $check @ids -MountedSha256 $IsoSha256 -BeforeAttach $pre
        if ($post.Phase -ne 'Attached' -or $post.LeafId -ne $LeafId) { throw 'Unexpected media transition' }
    }
    & $tool startvm "$MachineId" --type=gui
    if ($LASTEXITCODE) { throw 'Start failed. Inspect power state before recovery.' }
} finally {
    if ($media) { $media.Dispose() }
    $env:VBOX_USER_HOME = $previous
}
