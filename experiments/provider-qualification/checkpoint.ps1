#requires -Version 7.2
# Power off and eject first. Inspect by default. Restore only the current parent.
[CmdletBinding(SupportsShouldProcess,ConfirmImpact='High')]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId,
    [Parameter(Mandatory)][guid]$MachineId,
    [Parameter(Mandatory)][guid]$SnapshotId,
    [Parameter(Mandatory)][guid]$LeafId,
    [Parameter(Mandatory)][ValidateSet('Void','Restore','TakeClean','TakeReady')][string]$Action,
    [ValidatePattern('\A(m-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})\z')][string]$AcceptanceRef,
    [switch]$Apply
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
if ($PSBoundParameters.ContainsKey('Confirm') -and !$PSBoundParameters['Confirm']) {
    throw 'Cannot suppress checkpoint confirmation'
}
$ConfirmPreference = 'High'
if ($Action -in 'TakeClean','TakeReady' -and !$AcceptanceRef) { throw 'Acceptance evidence required' }
if (([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run unprivileged' }
if (Get-Process -Name VBoxSVC,VirtualBox,VirtualBoxVM,VBoxHeadless -ErrorAction SilentlyContinue) {
    throw 'Wait for prior VirtualBox processes to exit normally'
}
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
$tool = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe'
$previous = $env:VBOX_USER_HOME
try {
    $env:VBOX_USER_HOME = Join-Path $root 'control'
    $ids = @{ LabId=$LabId; MachineId=$MachineId; SnapshotId=$SnapshotId }
    $check = "$PSScriptRoot/check-hardware.ps1"
    $void = $Action -ceq 'Void'
    $restore = $void -or $Action -ceq 'Restore'
    $used = & $check @ids -AfterUse:(!$void)
    Assert-LabBaseline $root $used
    $grant = Read-LabRecord $root admissions $LeafId
    $receipt = Read-LabRecord $root restores $LeafId
    if ($void) {
        if (Test-Path -LiteralPath (Join-Path $root "attempts\$LeafId.json")) { throw 'Already consumed' }
        Assert-LabVoid $used $receipt $grant $LeafId
        $target = "Void unused admission for $LeafId and restore parent $SnapshotId"
    } else {
        $attempt = Read-LabRecord $root attempts $LeafId
        Assert-LabAdmission $grant $receipt $attempt.Purpose $attempt.IsoSha256
        Assert-LabTransition $used $attempt $grant $LeafId $Action
        $target = switch ($Action) {
            'Restore' { "Discard changes on $LeafId and restore current parent $SnapshotId" }
            'TakeClean' { 'Take 10-clean-os' }
            'TakeReady' { 'Take 20-offline-ready' }
        }
    }
    if (!$Apply -or !$PSCmdlet.ShouldProcess("$MachineId", $target)) { return $used }
    $again = & $check @ids -AfterUse:(!$void)
    if ($again.Invariant -ne $used.Invariant) { throw 'Configuration changed during confirmation' }
    if ($void) {
        Assert-LabVoid $again $receipt $grant $LeafId
        # Claim the same exclusive file as launch. Only one operation can proceed.
        Write-LabRecord $root attempts ([ordered]@{
            Utc=[DateTime]::UtcNow.ToString('o'); Kind='Void'; MachineId=$MachineId
            SnapshotId=$SnapshotId; LeafId=$LeafId; Invariant=$used.Invariant
        })
    } else { Assert-LabTransition $again $attempt $grant $LeafId $Action }
    Write-LabRecord $root transitions ([ordered]@{
        Utc=[DateTime]::UtcNow.ToString('o'); MachineId=$MachineId; SnapshotId=$SnapshotId
        Checkpoint=$used.Checkpoint; LeafId=$LeafId; Action=$Action; Invariant=$used.Invariant
        Purpose=$grant.Purpose; ReviewRef=$grant.ReviewRef; OwnerDecisionRef=$grant.OwnerDecisionRef
        AcceptanceRef=$AcceptanceRef
    })
    if ($restore) {
        & $tool snapshot "$MachineId" restore "$SnapshotId"
        if ($LASTEXITCODE) { throw 'Restore failed. Quarantine the lab.' }
        $fresh = & $check @ids
        if ($fresh.Phase -ne 'Fresh' -or $fresh.LeafId -eq $LeafId) { throw 'Missing new leaf' }
        Assert-LabBaseline $root $fresh
    } else {
        $next = if ($Action -eq 'TakeClean') { '10-clean-os' } else { '20-offline-ready' }
        & $tool snapshot "$MachineId" take "$next"
        if ($LASTEXITCODE) { throw 'Snapshot failed. Inspect the lab.' }
        $settings = Join-Path $root "Qualification-$LabId\Qualification-$LabId.vbox"
        Assert-LabPath $settings
        [xml]$doc = Get-Content -Raw -LiteralPath $settings
        $created = Get-LabSnapshotIdentity $doc.VirtualBox.Machine
        if ($created.ParentId -ne $SnapshotId -or $created.SnapshotId -eq $SnapshotId -or
            $created.Checkpoint -cne $next) { throw 'Unexpected new snapshot. Quarantine.' }
        $ids.SnapshotId = $created.SnapshotId
        $fresh = & $check @ids
        if ($fresh.ParentId -ne $SnapshotId -or $fresh.LeafId -eq $LeafId) { throw 'Unexpected new chain' }
        Write-LabRecord $root baselines ([ordered]@{
            Utc=[DateTime]::UtcNow.ToString('o'); MachineId=$MachineId; SnapshotId=$created.SnapshotId
            ParentId=$SnapshotId; Checkpoint=$next; TransitionLeaf=$LeafId; AcceptanceRef=$AcceptanceRef
        })
        Assert-LabBaseline $root $fresh
    }
    & $check @ids -RecordRestore
} finally {
    $env:VBOX_USER_HOME = $previous
}
