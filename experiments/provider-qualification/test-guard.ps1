#requires -Version 7.2
# Synthetic fixtures only, no VM commands, host inventory, network or external files.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
function Expect-Rejection([string]$Message, [scriptblock]$Action) {
    try { & $Action }
    catch {
        if ($_.Exception.Message -notlike "*$Message*") { throw }
        return
    }
    throw "Expected rejection ($Message)"
}

$snapshot = [guid]::NewGuid()
$leaf = [guid]::NewGuid()
$id = [guid]::NewGuid()
$temp = Join-Path ([IO.Path]::GetTempPath()) ("ac-lab-test-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $temp
try {
    $data = [byte[]]::new(34816)
    [Text.Encoding]::ASCII.GetBytes('CD001').CopyTo($data,32769)
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($data))
    $path = Get-LabIsoPath $temp $hash
    [IO.File]::WriteAllBytes($path,$data)
    $stream = Open-LabIso $temp $hash
    $stream.Dispose()
    $data[0] = 1
    [IO.File]::WriteAllBytes($path,$data)
    Expect-Rejection 'digest mismatch' { Open-LabIso $temp $hash }
    $descriptor = [Text.Encoding]::ASCII.GetBytes('synthetic descriptor')
    $bad = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($descriptor))
    [IO.File]::WriteAllBytes((Get-LabIsoPath $temp $bad),$descriptor)
    Expect-Rejection 'static ISO' { Open-LabIso $temp $bad }
    Expect-Rejection 'SHA-256' { Get-LabIsoPath $temp '../x.viso' }
    'PASS synthetic recognition, digest drift, text descriptor and path refusal'

    [xml]$doc = "<Machine currentSnapshot='{$snapshot}' currentStateModified='false'><MediaRegistry/><Hardware><StorageControllers><StorageController name='SATA'><AttachedDevice type='DVD' port='1' device='0' passthrough='false'/></StorageController></StorageControllers></Hardware></Machine>"
    $vm = $doc.Machine
    Assert-LabRestore $vm $snapshot
    $before = Get-LabInvariant $vm
    $vm.currentStateModified = 'true'
    Expect-Rejection 'Fresh cold' { Assert-LabRestore $vm $snapshot }
    $vm.RemoveAttribute('currentStateModified')
    Expect-Rejection 'Fresh cold' { Assert-LabRestore $vm $snapshot }
    Write-LabRecord $temp restores @{LeafId=$leaf}
    Write-LabRecord $temp attempts @{LeafId=$leaf}
    try { Write-LabRecord $temp attempts @{LeafId=$leaf}; throw 'Reused leaf accepted' }
    catch [IO.IOException] { }
    'PASS clean, dirty and unknown restore state, exclusive leaf accounting'

    Assert-LabDvd $vm @('"SATA-1-0"="emptydrive"') $temp ''
    $vm.SelectSingleNode('MediaRegistry').InnerXml = "<DVDImages><Image uuid='{$id}' location='$([IO.Path]::GetFileName($path))'/></DVDImages>"
    $vm.SelectSingleNode('.//AttachedDevice').InnerXml = "<Image uuid='{$id}'/>"
    $info = @(('"SATA-1-0"="' + $path.Replace('\','\\') + '"'),('"SATA-ImageUUID-1-0"="' + $id + '"'))
    Assert-LabDvd $vm $info $temp $hash
    Expect-Rejection 'Unexpected optical' { Assert-LabDvd $vm @('"SATA-1-0"="x.viso"') $temp $hash }
    if ($before -ne (Get-LabInvariant $vm)) { throw 'Media-only change rejected' }
    $vm.SetAttribute('unexpected','true')
    if ($before -eq (Get-LabInvariant $vm)) { throw 'Unrelated change accepted' }
    [xml]$extra = '<ExtraDataItem name="GUI/LastNormalWindowPosition" value="0,20,800,600"/>'
    Assert-LabExtras $extra
    $extra.DocumentElement.SetAttribute('name','GUI/Other')
    Expect-Rejection 'Unapproved' { Assert-LabExtras $extra }
    'PASS DVD identity, attachment-only comparison and GUI allowlist'

    $fresh = [pscustomobject]@{
        MachineId=$id; SnapshotId=$snapshot; Checkpoint='20-offline-ready'; Invariant=$before
        LeafId=$leaf; Phase='Fresh'
    }
    $grant = @{
        MachineId=$id; SnapshotId=$snapshot; Checkpoint=$fresh.Checkpoint; Invariant=$before
        LeafId=$leaf; Media=$hash.ToLowerInvariant(); Purpose='Provider'; OwnerDecisionRef='owner:synthetic'; ReviewRef='m-0123456789ab'
    }
    Write-LabRecord $temp admissions $grant
    $item = Read-LabRecord $temp admissions $leaf
    Assert-LabAdmission $item $fresh Provider $hash
    try { Write-LabRecord $temp admissions $grant; throw 'Admission overwrite accepted' }
    catch [IO.IOException] { }
    foreach ($field in 'SnapshotId','LeafId','MachineId','Invariant','Checkpoint') {
        $changed = $grant.Clone()
        $changed[$field] = 'changed'
        Expect-Rejection 'Admission mismatch' { Assert-LabAdmission $changed $fresh Provider $hash }
    }
    Expect-Rejection 'Admission media mismatch' { Assert-LabAdmission $item $fresh Provider $bad }
    Expect-Rejection 'Admission media mismatch' { Assert-LabAdmission $item $fresh Provider '' }
    Expect-Rejection 'reviewed admission' { Assert-LabAdmission $item $fresh Controls $hash }
    $item.OwnerDecisionRef = 'm-0123456789ab'
    Expect-Rejection 'owner decision' { Assert-LabAdmission $item $fresh Provider $hash }
    $item.OwnerDecisionRef = $grant.OwnerDecisionRef
    $item.ReviewRef = ''
    Expect-Rejection 'reviewed admission' { Assert-LabAdmission $item $fresh Provider $hash }
    'PASS admission binding, append-only records, media and review mismatches'

    $spent = $fresh.PSObject.Copy()
    $spent.Phase = 'AfterUse'
    $grant.Kind = 'Launch'
    $attempt = $grant.Clone()
    Assert-LabTransition $spent $attempt $grant $leaf Restore
    Expect-Rejection 'spent leaf' { Assert-LabTransition $fresh $attempt $grant $leaf Restore }
    Expect-Rejection 'spent leaf' { Assert-LabTransition $spent $attempt $grant $id Restore }
    Expect-Rejection 'Forbidden' { Assert-LabTransition $spent $attempt $grant $leaf TakeReady }
    $attempt.SnapshotId = $id
    Expect-Rejection 'Transition mismatch' { Assert-LabTransition $spent $attempt $grant $leaf Restore }
    foreach ($case in @(@('00-empty','WindowsSetup','TakeClean'),@('10-clean-os','Controls','TakeReady'))) {
        $spent.Checkpoint = $grant.Checkpoint = $case[0]
        $grant.Purpose = $case[1]
        Assert-LabTransition $spent ($grant.Clone()) $grant $leaf $case[2]
    }
    'PASS spent-leaf identity, restore scope, baseline order and provider exclusion'

    Expect-Rejection 'Wrong baseline' { Assert-LabPurpose '00-empty' Provider $hash }
    Expect-Rejection 'Wrong baseline' { Assert-LabPurpose '00-empty' Controls '' }
    Expect-Rejection 'pinned Windows' { Assert-LabPurpose '00-empty' WindowsSetup $hash }
    $grant.Checkpoint = $fresh.Checkpoint
    $grant.Purpose = 'Provider'
    Assert-LabVoid $fresh $fresh $grant $leaf
    Expect-Rejection 'unused pristine' { Assert-LabVoid $spent $fresh $grant $leaf }
    $grant.Invariant = 'wrong'
    Expect-Rejection 'Void identity' { Assert-LabVoid $fresh $fresh $grant $leaf }
    $other = [guid]::NewGuid()
    Write-LabRecord $temp attempts @{LeafId=$other; Kind='Void'}
    try { Write-LabRecord $temp attempts @{LeafId=$other; Kind='Launch'}; throw 'Void reused' }
    catch [IO.IOException] { }
    Expect-Rejection 'Cannot suppress' {
        & "$PSScriptRoot/checkpoint.ps1" -LabId abcdef01 -MachineId $id -SnapshotId $snapshot -LeafId $leaf -Action Restore -Confirm:$false
    }
    'PASS owner reference, shared purpose gate, void identity, single consumption and confirmation'

    $empty = [guid]::NewGuid()
    $clean = [guid]::NewGuid()
    $evidence = 'm-0123456789ab'
    [xml]$tree = "<Machine currentSnapshot='{$snapshot}'><Snapshot uuid='{$empty}' name='00-empty'><Snapshots><Snapshot uuid='{$clean}' name='10-clean-os'><Snapshots><Snapshot uuid='{$snapshot}' name='20-offline-ready'/></Snapshots></Snapshot></Snapshots></Snapshot></Machine>"
    $now = Get-LabSnapshotIdentity $tree.Machine
    if ($now.ParentId -ne $clean -or $now.SnapshotId -ne $snapshot) { throw 'Wrong immediate parent' }
    $fresh | Add-Member -NotePropertyName ParentId -NotePropertyValue $clean
    $fresh | Add-Member -NotePropertyName Lineage -NotePropertyValue $now.Lineage
    $rootState = [pscustomobject]@{
        MachineId=$id; SnapshotId=$empty; Checkpoint='00-empty'; ParentId=[guid]::Empty
        LeafId=[guid]::NewGuid(); Invariant=$before; Phase='Fresh'
        Lineage=@([pscustomobject]@{SnapshotId=$empty;Checkpoint='00-empty'})
    }
    $proof = New-LabRootRecord $rootState $rootState
    Write-LabRecord $temp baselines $proof
    Assert-LabBaseline $temp $rootState
    try { Write-LabRecord $temp baselines $proof; throw 'Root overwritten' }
    catch [IO.IOException] { }
    $proof.CheckJson += ' '
    Expect-Rejection 'Invalid root evidence' { Assert-LabRootEvidence $proof }
    $dirty = $rootState.PSObject.Copy()
    $dirty.Phase = 'AfterUse'
    Expect-Rejection 'Root receipt mismatch' { New-LabRootRecord $dirty $rootState }
    Expect-Rejection 'parentless' { New-LabRootRecord $dirty $dirty }
    $dirty.Phase = 'Fresh'
    $dirty.ParentId = $clean
    Expect-Rejection 'Invalid root evidence' { New-LabRootRecord $dirty $dirty }
    'PASS exclusive root registration, checker digest, receipt, freshness and parent checks'
    foreach ($row in @(@($clean,$empty,'10-clean-os','00-empty','TakeClean'),@($snapshot,$clean,'20-offline-ready','10-clean-os','TakeReady'))) {
        $fromLeaf = [guid]::NewGuid()
        Write-LabRecord $temp transitions @{
            MachineId=$id; SnapshotId=$row[1]; Checkpoint=$row[3]; Action=$row[4]
            LeafId=$fromLeaf; AcceptanceRef=$evidence
        }
        Write-LabRecord $temp baselines @{
            MachineId=$id; SnapshotId=$row[0]; ParentId=$row[1]; Checkpoint=$row[2]
            TransitionLeaf=$fromLeaf; AcceptanceRef=$evidence
        }
    }
    Assert-LabBaseline $temp $fresh
    $fresh.ParentId = $empty
    Expect-Rejection 'Baseline record mismatch' { Assert-LabBaseline $temp $fresh }
    $fresh.ParentId = $clean
    $fresh.SnapshotId = [guid]::NewGuid()
    Expect-Rejection 'Ledger differs' { Assert-LabBaseline $temp $fresh }
    $fresh.SnapshotId = $snapshot
    $fresh.Lineage[2].Checkpoint = 'other'
    Expect-Rejection 'Ledger differs' { Assert-LabBaseline $temp $fresh }
    $fresh.Lineage[2].Checkpoint = '00-empty'
    $fresh.Lineage[2].SnapshotId = [guid]::NewGuid()
    Expect-Rejection 'Ledger differs' { Assert-LabBaseline $temp $fresh }
    $fresh.Lineage = $fresh.Lineage[0..1]
    Expect-Rejection 'Ledger differs' { Assert-LabBaseline $temp $fresh }
    $tree.Machine.currentSnapshot = $empty.ToString('B')
    Expect-Rejection 'outside the current chain' { Get-LabSnapshotIdentity $tree.Machine }
    'PASS baseline lineage, same-name substitution, missing and changed ancestors'
} finally {
    if ((Resolve-Path -LiteralPath $temp).Path -ne $temp -or (Split-Path -Leaf $temp) -notmatch '^ac-lab-test-[a-f0-9]{32}$') {
        throw 'Unexpected scratch path'
    }
    Assert-LabPath $temp
    Remove-Item -LiteralPath $temp -Recurse -Force
}
