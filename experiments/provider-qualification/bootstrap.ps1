#requires -Version 7.2
# Inspect by default. No boot, restore, admission, or caller-supplied evidence.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId,
    [Parameter(Mandatory)][guid]$MachineId,
    [Parameter(Mandatory)][guid]$SnapshotId,
    [Parameter(Mandatory)][guid]$LeafId,
    [switch]$Register
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
if ([guid]::Empty -in @($MachineId,$SnapshotId,$LeafId)) { throw 'Missing root identity' }
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
$fresh = & "$PSScriptRoot/check-hardware.ps1" -LabId $LabId -MachineId $MachineId -SnapshotId $SnapshotId
if ($fresh.LeafId -ne $LeafId) { throw 'Unexpected active disk' }
$receipt = Read-LabRecord $root restores $LeafId
foreach ($kind in 'baselines','admissions','attempts','transitions') {
    $dir = Join-Path $root $kind
    if (Test-Path -LiteralPath $dir) { throw "Existing $kind ledger. Stop and inspect." }
}
$base = New-LabRootRecord $fresh $receipt
if ($Register) {
    Write-LabRecord $root baselines $base
    Assert-LabBaseline $root $fresh
}
[pscustomobject]@{ Registered=$Register.IsPresent; Evidence=$base.AcceptanceRef; Check=$fresh }
