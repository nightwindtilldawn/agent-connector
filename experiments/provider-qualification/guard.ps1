# Host-only helpers. These do not invoke VirtualBox.
function Assert-LabPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.LinkType) {
        throw 'Linked path in lab'
    }
}

function Assert-LabRestore($Vm, [guid]$Snapshot) {
    if ($Snapshot -eq [guid]::Empty -or
        $Vm.GetAttribute('currentSnapshot') -ne $Snapshot.ToString('B') -or
        $Vm.GetAttribute('currentStateModified') -cne 'false') {
        throw 'Fresh cold restore required'
    }
}

function Assert-LabExtras([xml]$Xml) {
    foreach ($item in $Xml.SelectNodes("//*[local-name()='ExtraDataItem']")) {
        # Only numeric geometry saved by the local display. No settings namespace wildcard.
        if ($item.GetAttribute('name') -cne 'GUI/LastNormalWindowPosition' -or
            $item.GetAttribute('value') -cnotmatch '\A-?\d{1,6},-?\d{1,6},\d{1,6},\d{1,6}(,max)?\z') {
            throw 'Unapproved VirtualBox extra data'
        }
    }
}

function Get-LabIsoPath([string]$Machine, [string]$Sha256) {
    if ($Sha256 -notmatch '\A[0-9a-f]{64}\z') { throw 'Expected a reviewed ISO SHA-256' }
    Join-Path $Machine ($Sha256.ToLowerInvariant() + '.iso')
}

function Open-LabIso([string]$Machine, [string]$Sha256) {
    $file = Get-LabIsoPath $Machine $Sha256
    Assert-LabPath $Machine
    Assert-LabPath $file
    $handle = [IO.File]::Open($file, 'Open', 'Read', 'Read')
    try {
        if ((Get-FileHash -InputStream $handle -Algorithm SHA256).Hash -ne $Sha256) {
            throw 'ISO digest mismatch'
        }
        # Require optical volume recognition at sector 16, never a text VISO recipe.
        $handle.Position = 32769
        $marker = [byte[]]::new(5)
        if ($handle.Read($marker, 0, 5) -ne 5 -or
            [Text.Encoding]::ASCII.GetString($marker) -cnotin @('CD001','BEA01')) {
            throw 'Expected a static ISO or UDF volume'
        }
        return $handle
    } catch {
        $handle.Dispose()
        throw
    }
}

function Assert-LabDvd($Vm, [string[]]$Info, [string]$Machine, [string]$Sha256) {
    $dvd = $Vm.SelectNodes("./*[local-name()='Hardware']/*[local-name()='StorageControllers']/*[local-name()='StorageController' and @name='SATA']/*[local-name()='AttachedDevice' and @type='DVD' and @port='1' and @device='0']")
    if ($dvd.Count -ne 1 -or $dvd.Item(0).GetAttribute('passthrough') -cne 'false') {
        throw 'Expected a non-passthrough virtual DVD'
    }
    $lines = @($Info -cmatch '^"SATA-1-0"=')
    if ($lines.Count -ne 1) { throw 'Ambiguous DVD' }
    if (!$Sha256) {
        if ($lines[0] -cne '"SATA-1-0"="emptydrive"' -or $dvd.Item(0).HasChildNodes) {
            throw 'DVD must be empty'
        }
        return
    }
    $file = Get-LabIsoPath $Machine $Sha256
    $images = $dvd.Item(0).SelectNodes("./*[local-name()='Image']")
    if ($lines[0] -cne ('"SATA-1-0"="' + $file.Replace('\','\\') + '"') -or $images.Count -ne 1) {
        throw 'Unexpected optical medium'
    }
    $id = [guid]$images.Item(0).GetAttribute('uuid')
    $match = @($Vm.SelectNodes("./*[local-name()='MediaRegistry']/*[local-name()='DVDImages']/*[local-name()='Image']") |
        Where-Object { $_.GetAttribute('uuid') -eq $id.ToString('B') })
    if ($match.Count -ne 1 -or $match[0].GetAttribute('location') -cne [IO.Path]::GetFileName($file) -or
        $Info -notcontains ('"SATA-ImageUUID-1-0"="' + $id + '"')) {
        throw 'Optical registry mismatch'
    }
}

function Write-LabRecord([string]$Root, [ValidateSet('attempts','restores','admissions','transitions','baselines')][string]$Kind, $Record) {
    # Never overwrite a previous receipt, admission, attempt or discard notice.
    $ledger = Join-Path $Root $Kind
    if (!(Test-Path -LiteralPath $ledger)) { $null = New-Item -ItemType Directory -Path $ledger }
    Assert-LabPath $ledger
    $key = if ($Kind -eq 'baselines') { [guid]$Record.SnapshotId } else { [guid]$Record.LeafId }
    if ($key -eq [guid]::Empty) { throw 'Missing ledger key' }
    $path = Join-Path $ledger ($key.ToString() + '.json')
    $file = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes(($Record | ConvertTo-Json -Compress))
        $file.Write($bytes, 0, $bytes.Length)
        $file.Flush($true)
    } finally { $file.Dispose() }
}

function Get-LabInvariant($Vm) {
    # Compare before and after attaching a DVD. Only these media fields may vary.
    $copy = $Vm.CloneNode($true)
    $copy.RemoveAttribute('currentStateModified')
    foreach ($node in $copy.SelectNodes("./*[local-name()='MediaRegistry']/*[local-name()='DVDImages'] | ./*[local-name()='Hardware']/*[local-name()='StorageControllers']/*[local-name()='StorageController']/*[local-name()='AttachedDevice' and @type='DVD']/*[local-name()='Image']")) {
        $null = $node.ParentNode.RemoveChild($node)
    }
    # Equivalent <tag></tag> and <tag/> must hash alike after removing media nodes.
    foreach ($empty in $copy.SelectNodes('.//*[not(node())]')) { $empty.IsEmpty = $true }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($copy.OuterXml)))
}

function Assert-LabAdmission($Record, $Fresh, [string]$Purpose, [string]$IsoSha256) {
    # One independently reviewed tuple per restore, including an explicit absence of media.
    if ($Fresh.Phase -cne 'Fresh' -or $Record.Purpose -cne $Purpose -or
        $Record.ReviewRef -isnot [string] -or $Record.ReviewRef -cnotmatch '\A(m-[0-9a-f]{12}|[0-9a-f]{40})\z') {
        throw 'Expected a reviewed admission for this purpose'
    }
    foreach ($key in 'MachineId','SnapshotId','Checkpoint','LeafId','Invariant') {
        if ([string]$Record.$key -cne [string]$Fresh.$key) { throw "Admission mismatch ($key)" }
    }
    if ($Record.OwnerDecisionRef -isnot [string] -or $Record.OwnerDecisionRef -cnotmatch '\Aowner:[A-Za-z0-9._/-]{1,120}\z') {
        throw 'Missing owner decision reference'
    }
    Assert-LabPurpose $Fresh.Checkpoint $Purpose $IsoSha256
    $expected = if ($IsoSha256) { $IsoSha256.ToLowerInvariant() } else { 'none' }
    if ($Record.Media -isnot [string] -or $Record.Media -cne $expected -or
        ($expected -eq 'none' -and $Purpose -ne 'Controls') -or
        ($expected -ne 'none' -and $expected -cnotmatch '\A[0-9a-f]{64}\z')) {
        throw 'Admission media mismatch'
    }
}

function Read-LabRecord([string]$Root, [ValidateSet('admissions','attempts','restores','baselines','transitions')][string]$Kind, [guid]$LeafId) {
    $folder = Join-Path $Root $Kind
    $file = Join-Path $folder "$LeafId.json"
    Assert-LabPath $folder
    Assert-LabPath $file
    $record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -ErrorAction Stop
    $field = if ($Kind -eq 'baselines') { 'SnapshotId' } else { 'LeafId' }
    if ($record -isnot [pscustomobject] -or $record.$field -cne $LeafId.ToString()) {
        throw "Unexpected $Kind record"
    }
    return $record
}

function Assert-LabTransition($Current, $Attempt, $Grant, [guid]$ExpectedLeaf, [string]$Action) {
    if ($Current.Phase -ne 'AfterUse' -or $Current.LeafId -ne $ExpectedLeaf -or
        $ExpectedLeaf -eq [guid]::Empty) { throw 'Expected the spent leaf' }
    foreach ($key in 'MachineId','SnapshotId','Checkpoint','LeafId') {
        if ([string]$Attempt.$key -cne [string]$Current.$key -or
            [string]$Grant.$key -cne [string]$Current.$key) { throw "Transition mismatch ($key)" }
    }
    if ($Attempt.Kind -cne 'Launch' -or $Attempt.OwnerDecisionRef -cne $Grant.OwnerDecisionRef -or
        $Attempt.Purpose -cne $Grant.Purpose -or $Attempt.ReviewRef -cne $Grant.ReviewRef -or
        $Attempt.Invariant -cne $Grant.Invariant) { throw 'Unexpected launch provenance' }
    switch -CaseSensitive ($Action) {
        'Restore' { return }
        'TakeClean' {
            if ($Current.Checkpoint -ceq '00-empty' -and $Attempt.Purpose -ceq 'WindowsSetup') { return }
        }
        'TakeReady' {
            if ($Current.Checkpoint -ceq '10-clean-os' -and $Attempt.Purpose -ceq 'Controls') { return }
        }
    }
    throw 'Forbidden snapshot transition'
}

function Assert-LabPurpose([string]$Checkpoint, [string]$Purpose, [string]$Digest) {
    $allowed = @{ Inspect=@('00-empty','10-clean-os','20-offline-ready'); WindowsSetup=@('00-empty')
        Controls=@('10-clean-os','20-offline-ready'); Provider=@('20-offline-ready') }
    if (!$allowed.ContainsKey($Purpose) -or $Checkpoint -cnotin $allowed[$Purpose]) { throw 'Wrong baseline for purpose' }
    if ($Purpose -eq 'WindowsSetup' -and $Digest -ne 'BC3F24086EBADC94489066B5AD78089E2CF5C3491E90E790BB81A2B199C10E38') {
        throw 'Expected the pinned Windows evaluation'
    }
}

function Get-LabSnapshotIdentity($Vm) {
    $id = [guid]$Vm.GetAttribute('currentSnapshot')
    if ($id -eq [guid]::Empty) { throw 'Missing snapshot UUID' }
    $matchesById = @($Vm.SelectNodes(".//*[local-name()='Snapshot']") |
        Where-Object { $_.GetAttribute('uuid') -eq $id.ToString('B') })
    if ($matchesById.Count -ne 1) { throw 'Missing or duplicate snapshot UUID' }
    $node = $matchesById[0]
    $lineage = @()
    while ($null -ne $node) {
        $key = [guid]$node.GetAttribute('uuid')
        if ($key -eq [guid]::Empty -or ($lineage.Count -and $key -in $lineage.SnapshotId)) { throw 'Invalid snapshot ancestry' }
        $lineage += [pscustomobject]@{ SnapshotId=$key; Checkpoint=$node.GetAttribute('name') }
        $node = $node.SelectSingleNode("ancestor::*[local-name()='Snapshot'][1]")
    }
    if ($lineage.Count -ne $Vm.SelectNodes(".//*[local-name()='Snapshot']").Count) {
        throw 'Unexpected snapshots outside the current chain'
    }
    $parent = if ($lineage.Count -gt 1) { $lineage[1].SnapshotId } else { [guid]::Empty }
    [pscustomobject]@{ SnapshotId=$id; Checkpoint=$lineage[0].Checkpoint; ParentId=$parent; Lineage=$lineage }
}

function Get-LabEvidenceHash([string]$Json) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Json)
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}

function Assert-LabRootEvidence($Base) {
    if ($Base.TransitionLeaf -cne 'bootstrap' -or $Base.ParentId -ne [guid]::Empty.ToString() -or
        $Base.Checkpoint -cne '00-empty' -or $Base.CheckJson -isnot [string] -or
        (Get-LabEvidenceHash $Base.CheckJson) -cne $Base.AcceptanceRef) { throw 'Invalid root evidence' }
    $proof = $Base.CheckJson | ConvertFrom-Json -ErrorAction Stop
    if ($proof.Phase -cne 'Fresh' -or $proof.Checkpoint -cne '00-empty' -or
        $proof.ParentId -ne [guid]::Empty.ToString() -or $proof.SnapshotId -cne [string]$Base.SnapshotId -or
        $proof.MachineId -cne [string]$Base.MachineId -or $proof.Lineage.Count -ne 1 -or
        $proof.Lineage[0].SnapshotId -cne $proof.SnapshotId -or $proof.Lineage[0].Checkpoint -cne '00-empty') {
        throw 'Expected fresh, parentless 00-empty evidence'
    }
}

function New-LabRootRecord($Fresh, $Receipt) {
    foreach ($key in 'MachineId','SnapshotId','Checkpoint','Phase','LeafId','Invariant') {
        if ([string]$Fresh.$key -cne [string]$Receipt.$key) { throw 'Root receipt mismatch' }
    }
    $json = $Fresh | ConvertTo-Json -Compress -Depth 6
    $base = [ordered]@{
        Utc=[DateTime]::UtcNow.ToString('o'); MachineId=$Fresh.MachineId; SnapshotId=$Fresh.SnapshotId
        Checkpoint=$Fresh.Checkpoint; ParentId=$Fresh.ParentId; TransitionLeaf='bootstrap'
        CheckJson=$json; AcceptanceRef=(Get-LabEvidenceHash $json)
    }
    Assert-LabRootEvidence $base
    return $base
}

function Assert-LabBaseline([string]$Root, $State) {
    $id = [guid]$State.SnapshotId
    $name = $State.Checkpoint
    $parent = [guid]$State.ParentId
    $index = 0
    while ($true) {
        if ($index -ge $State.Lineage.Count -or $State.Lineage[$index].SnapshotId -ne $id -or
            $State.Lineage[$index].Checkpoint -cne $name) { throw 'Ledger differs from snapshot XML' }
        $index++
        $base = Read-LabRecord $Root baselines $id
        if ($base.MachineId -cne [string]$State.MachineId -or $base.Checkpoint -cne $name -or
            $base.ParentId -cne $parent.ToString() -or $base.AcceptanceRef -isnot [string] -or
            $base.AcceptanceRef -cnotmatch '\A(m-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})\z') {
            throw 'Baseline record mismatch'
        }
        if ($name -ceq '00-empty') {
            if ($index -ne $State.Lineage.Count) { throw 'Unexpected ancestor of empty root' }
            Assert-LabRootEvidence $base
            return
        }
        if ($parent -eq [guid]::Empty -or $parent -eq $id) { throw 'Missing parent' }
        switch -CaseSensitive ($name) {
            '10-clean-os' { $action='TakeClean'; $name='00-empty' }
            '20-offline-ready' { $action='TakeReady'; $name='10-clean-os' }
            default { throw 'Unknown baseline' }
        }
        $transition = Read-LabRecord $Root transitions $base.TransitionLeaf
        if ($transition.MachineId -cne $base.MachineId -or $transition.SnapshotId -cne $base.ParentId -or
            $transition.Checkpoint -cne $name -or $transition.Action -cne $action -or
            $transition.AcceptanceRef -cne $base.AcceptanceRef) { throw 'Unmatched baseline transition' }
        $id = $parent
        $parent = [guid](Read-LabRecord $Root baselines $id).ParentId
    }
}

function Assert-LabVoid($Current, $Receipt, $Grant, [guid]$LeafId) {
    if ($Current.Phase -cne 'Fresh' -or $Receipt.Phase -cne 'Fresh' -or [guid]$Current.LeafId -ne $LeafId) {
        throw 'Void requires an unused pristine leaf'
    }
    foreach ($key in 'MachineId','LeafId','SnapshotId','Checkpoint','Invariant') {
        if ([string]$Current.$key -cne [string]$Receipt.$key -or [string]$Current.$key -cne [string]$Grant.$key) {
            throw 'Void identity mismatch'
        }
    }
}
