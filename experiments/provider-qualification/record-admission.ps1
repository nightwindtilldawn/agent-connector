#requires -Version 7.2
# Transcribe the reviewed tuple, never infer approval from the currently registered VM.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId,
    [Parameter(Mandatory)][guid]$MachineId,
    [Parameter(Mandatory)][guid]$SnapshotId,
    [Parameter(Mandatory)][guid]$LeafId,
    [Parameter(Mandatory)][ValidateSet('00-empty','10-clean-os','20-offline-ready')][string]$Checkpoint,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Invariant,
    [Parameter(Mandatory)][ValidateSet('WindowsSetup','Controls','Provider')][string]$Purpose,
    [Parameter(Mandatory)][ValidatePattern('^(none|[a-f0-9]{64})$')][string]$Media,
    [Parameter(Mandatory)][string]$ReviewRef,
    [Parameter(Mandatory)][string]$OwnerDecisionRef
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
Assert-LabPath (Split-Path -Parent $root)
Assert-LabPath $root
$fresh = Read-LabRecord $root restores $LeafId
if (Test-Path -LiteralPath (Join-Path $root "attempts\$LeafId.json")) { throw 'Already consumed' }
$entry = [ordered]@{
    Utc=[DateTime]::UtcNow.ToString('o'); MachineId=$MachineId; SnapshotId=$SnapshotId
    LeafId=$LeafId; Checkpoint=$Checkpoint; Invariant=$Invariant.ToUpperInvariant()
    OwnerDecisionRef=$OwnerDecisionRef; Purpose=$Purpose; Media=$Media.ToLowerInvariant(); ReviewRef=$ReviewRef
}
$digest = if ($Media -eq 'none') { '' } else { $Media }
Assert-LabAdmission $entry $fresh $Purpose $digest
$live = & "$PSScriptRoot/check-hardware.ps1" -LabId $LabId -MachineId $MachineId -SnapshotId $SnapshotId
Assert-LabAdmission $entry $live $Purpose $digest
Assert-LabBaseline $root $live
Write-LabRecord $root admissions $entry
