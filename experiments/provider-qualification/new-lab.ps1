#requires -Version 7.2
# Create a NEW blank powered-off lab. Never attach host files, start, restore or overwrite.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}$')][string]$LabId)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$tool = 'C:\Program Files\Oracle\VirtualBox\VBoxManage.exe'
$root = Join-Path $env:LOCALAPPDATA "ProviderQualification\Windows-$LabId"
$name = "Qualification-$LabId"
$disk = Join-Path $root "$name\Windows.vdi"
if (Get-Process -Name VBoxSVC,VirtualBox,VirtualBoxVM,VBoxHeadless -ErrorAction SilentlyContinue) {
    throw 'Existing VirtualBox process. Wait for it to close normally.'
}
if (Test-Path -LiteralPath $root) { throw 'Lab already exists' }
$null = New-Item -ItemType Directory -Path $root
$control = Join-Path $root 'control'
$null = New-Item -ItemType Directory -Path $control
$previous = $env:VBOX_USER_HOME
function Invoke-LabVBox {
    & $tool @args
    if ($LASTEXITCODE -ne 0) { throw "VirtualBox $($args[0]) failed. Leave powered off and inspect." }
}
try {
    $env:VBOX_USER_HOME = $control
    $signature = Get-AuthenticodeSignature -LiteralPath $tool
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN="Oracle America, Inc.",*' -or
        (& $tool --version) -ne '7.2.22r175245') { throw 'Unexpected VirtualBox build' }
    if (Invoke-LabVBox list vms) { throw 'Unexpected registered machines' }
    if (!(Test-Path -LiteralPath (Join-Path $control 'VBoxSVC.log') -PathType Leaf)) {
        throw 'Private inventory missing'
    }
    Invoke-LabVBox setproperty machinefolder $root
    Invoke-LabVBox updatecheck modify --disable
    Invoke-LabVBox createvm "--name=$name" --platform-architecture=x86 --ostype=Windows11_64 "--basefolder=$root" --register
    $options = @(
        '--cpus=2', '--memory=4096', '--cpu-execution-cap=80', '--vm-process-priority=low',
        '--chipset=piix3', '--ioapic=on', '--firmware=efi64', '--tpm-type=2.0',
        '--graphicscontroller=vboxsvga', '--vram=128', '--accelerate-3d=off',
        '--nested-hw-virt=off', '--boot1=dvd', '--boot2=disk', '--boot3=none', '--boot4=none',
        '--clipboard-mode=disabled', '--clipboard-file-transfers=disabled', '--drag-and-drop=disabled',
        '--audio-enabled=off', '--audio-in=off', '--audio-out=off', '--vrde=off', '--recording=off',
        '--mouse=ps2', '--keyboard=ps2', '--usb-ohci=off', '--usb-ehci=off', '--usb-xhci=off'
    )
    $options += 1..8 | ForEach-Object { "--nic$_=none" }
    Invoke-LabVBox modifyvm $name @options
    Invoke-LabVBox modifynvram $name inituefivarstore
    Invoke-LabVBox modifynvram $name enrollmssignatures
    Invoke-LabVBox modifynvram $name enrollorclpk
    Invoke-LabVBox modifynvram $name secureboot --enable
    Invoke-LabVBox createmedium disk "--filename=$disk" --format=VDI --size=81920 --variant=Standard
    Invoke-LabVBox storagectl $name --name=SATA --add=sata --controller=IntelAhci --portcount=2
    Invoke-LabVBox storageattach $name --storagectl=SATA --port=0 --device=0 --type=hdd "--medium=$disk"
    Invoke-LabVBox storageattach $name --storagectl=SATA --port=1 --device=0 --type=dvddrive --medium=emptydrive --passthrough=off
    Invoke-LabVBox showvminfo $name --machinereadable
} finally {
    $env:VBOX_USER_HOME = $previous
}
