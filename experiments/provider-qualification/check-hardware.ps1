#requires -Version 7.2
# Cold hardware inspection only. No guest start. Supply the approved snapshot UUID after restore.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId,
    [Parameter(Mandatory)][guid]$MachineId,
    [guid]$SnapshotId = [guid]::Empty,
    [string]$MountedSha256,
    [pscustomobject]$BeforeAttach,
    [switch]$RecordRestore,
    [switch]$AfterUse
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/guard.ps1"
$tool = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe'
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
$name = "Qualification-$LabId"
$machine = Join-Path $root $name
$settings = Join-Path $machine "$name.vbox"
$disk = Join-Path $machine 'Windows.vdi'
$control = Join-Path $root 'control'
foreach ($item in @((Split-Path -Parent $root),$root,$control,$machine,$settings,$disk,(Join-Path $machine "$name.nvram"))) {
    Assert-LabPath $item
}
$previous = $env:VBOX_USER_HOME
try {
    $env:VBOX_USER_HOME = $control
    $signature = Get-AuthenticodeSignature -LiteralPath $tool
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN="Oracle America, Inc.",*' -or
        (& $tool --version) -ne '7.2.22r175245') { throw 'Unexpected VirtualBox build' }
    $packs = & $tool list extpacks
    if ($LASTEXITCODE -or "$packs".Trim() -ne 'Extension Packs: 0') { throw 'Check extension packs' }
    $info = & $tool showvminfo "$MachineId" --machinereadable
    if ($LASTEXITCODE) { throw 'VM query failed' }
    $required = @(
        "name=""$name""", "UUID=""$MachineId""", ('CfgFile="' + $settings.Replace('\','\\') + '"'),
        'VMState="poweroff"', 'memory=4096', 'cpus=2', 'cpuexecutioncap=80', 'vmprocpriority="low"',
        'chipset="piix3"', 'firmware="EFI64"', 'SecureBoot="on"', 'nested-hw-virt="off"', 'pagefusion="off"',
        'accelerate3d="off"', 'usb="off"', 'ehci="off"', 'xhci="off"', 'audio="none"',
        'audio_in="off"', 'audio_out="off"', 'clipboard="disabled"', 'clipboard_file_transfers="off"',
        'draganddrop="disabled"', 'vrde="off"', 'recording_enabled="off"', 'recording_started="off"',
        'teleporterenabled="off"', 'autostart-enabled="off"', 'tracing-enabled="off"',
        'storagecontrollername0="SATA"', 'storagecontrollerportcount0="2"'
    )
    $required += 1..8 | ForEach-Object { "nic$_=""none""" }
    $required += 1..4 | ForEach-Object { "uart$_=""off""" }
    $required += 1..2 | ForEach-Object { "lpt$_=""off""" }
    foreach ($entry in $required) {
        if ($info -cnotcontains $entry) { throw "Missing expected VM attribute $entry" }
    }
    if ($info -match '^(SharedFolder|storagecontrollername[1-9]|Forwarding)') { throw 'Unexpected attachment or snapshot' }
    [xml]$xml = Get-Content -LiteralPath $settings -Raw
    $vm = $xml.VirtualBox.Machine
    $tpm = $vm.Hardware.TrustedPlatformModule
    $drive = $vm.MediaRegistry.HardDisks.HardDisk
    if ($tpm.type -ne 'v2_0' -or $tpm.location -ne '' -or $drive.format -ne 'VDI' -or
        $drive.location -ne 'Windows.vdi' -or $drive.type -ne 'Normal' -or
        $xml.SelectSingleNode("//*[local-name()='SharedFolder' or local-name()='HostDrive' or local-name()='Forwarding']")) {
        throw 'Unexpected TPM, storage or device settings'
    }
    Assert-LabExtras $xml
    Assert-LabDvd $vm $info $machine $MountedSha256
    $invariant = Get-LabInvariant $vm
    if ($AfterUse) {
        if ($MountedSha256 -or $RecordRestore -or $BeforeAttach -or $SnapshotId -eq [guid]::Empty -or
            $vm.GetAttribute('currentSnapshot') -ne $SnapshotId.ToString('B')) { throw 'Invalid post-use check' }
        # This phase can never issue a fresh receipt or pass the boot gate.
        $phase = 'AfterUse'
    } elseif ($MountedSha256) {
        if (!$BeforeAttach -or $SnapshotId -eq [guid]::Empty -or $BeforeAttach.Invariant -ne $invariant -or
            $BeforeAttach.Phase -ne 'Fresh' -or $BeforeAttach.SnapshotId -ne $SnapshotId -or
            $BeforeAttach.MachineId -ne $MachineId) { throw 'Unexpected change during attachment' }
        $phase = 'Attached'
    } elseif ($SnapshotId -ne [guid]::Empty) {
        Assert-LabRestore $vm $SnapshotId
        $phase = 'Fresh'
    } else { $phase = 'Initial' }
    $attached = $disk
    $leaf = $drive
    if ($SnapshotId -eq [guid]::Empty) {
        if ($info -match '^SnapshotName' -or $drive.SelectSingleNode("./*[local-name()='HardDisk']")) {
            throw 'Specify the approved snapshot ID'
        }
    } else {
        if ($info -notcontains "CurrentSnapshotUUID=""$SnapshotId""") { throw 'Wrong checkpoint' }
        $snapshotDir = Join-Path $machine 'Snapshots'
        Assert-LabPath $snapshotDir
        # Accept only a single linear chain of VM-local VDI images in the private registry.
        $depth = 0
        while ($true) {
            $children = $leaf.SelectNodes("./*[local-name()='HardDisk']")
            if ($children.Count -eq 0) { break }
            if ($children.Count -ne 1 -or ++$depth -gt 16) { throw 'Unexpected snapshot chain' }
            $leaf = $children.Item(0)
            $id = ([guid]$leaf.uuid).ToString('B')
            if ($leaf.format -ne 'VDI' -or $leaf.location -ne "Snapshots/$id.vdi") { throw 'Unexpected differencing disk' }
            $attached = "$snapshotDir/$id.vdi"
            Assert-LabPath $attached
        }
        if (!$depth) { throw 'No differencing disk' }
    }
    if ($info -cnotcontains ('"SATA-0-0"="' + $attached.Replace('\','\\') + '"') -or
        $info -notcontains ('"SATA-ImageUUID-0-0"="' + ([guid]$leaf.uuid).ToString() + '"')) {
        throw 'Unexpected active disk'
    }
    $lineage = @()
    $checkpointName = ''
    $parentId = [guid]::Empty
    if ($SnapshotId -ne [guid]::Empty) {
        $entry = @($info -cmatch '^CurrentSnapshotName="[^"]+"$')
        if ($entry.Count -ne 1) { throw 'Expected one checkpoint name' }
        $checkpointName = $entry[0].Split('"')[1]
        $identity = Get-LabSnapshotIdentity $vm
        if ($identity.SnapshotId -ne $SnapshotId -or $identity.Checkpoint -cne $checkpointName) {
            throw 'Snapshot identity differs between inventory and XML'
        }
        $parentId = $identity.ParentId
        $lineage = $identity.Lineage
    }
    $result = [pscustomobject]@{
        Utc = [DateTime]::UtcNow.ToString('o')
        Checkpoint = $checkpointName
        ParentId = $parentId
        Lineage = $lineage
        Phase = $phase
        MachineId = $MachineId
        SnapshotId = $SnapshotId
        LeafId = [guid]$leaf.uuid
        Invariant = $invariant
        FixedValues = $required.Count
    }
    if ($RecordRestore) {
        if ($phase -ne 'Fresh') { throw 'Cannot record a non-pristine machine' }
        Write-LabRecord $root restores $result
    }
    $result
} finally {
    $env:VBOX_USER_HOME = $previous
}
