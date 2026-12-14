#requires -Version 7.2
# Host only. Read aggregate resource counters, never process command lines or guest data.
[CmdletBinding()]
param([switch]$FirmwareOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$os = Get-CimInstance Win32_OperatingSystem
$system = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor
$features = Get-CimInstance Win32_OptionalFeature -Filter "Name='HypervisorPlatform' OR Name='VirtualMachinePlatform' OR Name='Microsoft-Hyper-V-All'"
$security = Get-CimInstance -Namespace root\Microsoft\Windows\DeviceGuard -ClassName Win32_DeviceGuard
$installed = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -match 'VMware Workstation|VirtualBox|QEMU|Docker Desktop' } |
    Select-Object DisplayName, DisplayVersion
$vmProcesses = @(Get-Process -Name VirtualBoxVM,VBoxHeadless,vmware-vmx,vmwp,qemu-system-* -ErrorAction SilentlyContinue)
$busy = Get-Process -Name node,claude,codex,grok,antigravity,code -ErrorAction SilentlyContinue |
    Group-Object ProcessName | Select-Object Name,Count,@{n='PrivateMiB';e={
        [math]::Ceiling(($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)
    }}

# Retain 8 GiB available and 6 GiB commit after the guest plus 1 GiB overhead.
# Reduced memory is for empty EFI only. Never boot an OS at that size.
$guestMiB = if ($FirmwareOnly) { 1024 } else { 4096 }
$samples = foreach ($i in 1..6) {
    if ($i -gt 1) { Start-Sleep -Seconds 2 }
    $mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
    $proc = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
    $disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"
    foreach ($value in @($mem.AvailableMBytes, $mem.CommitLimit, $mem.CommittedBytes, $proc.PercentProcessorTime, $disk.PercentIdleTime)) {
        if ($null -eq $value) { throw 'Incomplete host performance sample' }
    }
    [pscustomobject]@{
        AvailableMiB = $mem.AvailableMBytes
        CommitFreeMiB = [math]::Floor(($mem.CommitLimit - $mem.CommittedBytes) / 1MB)
        CpuPercent = $proc.PercentProcessorTime
        DiskIdlePercent = $disk.PercentIdleTime
    }
}
$free = [math]::Floor([System.IO.DriveInfo]::new('C').AvailableFreeSpace / 1GB)
$hold = @(
    if ($free -lt 200) { 'disk' }
    if ($vmProcesses.Count) { 'other VM process' }
    if ($system.NumberOfLogicalProcessors -lt 8) { 'logical processors' }
    if (($samples.AvailableMiB | Measure-Object -Minimum).Minimum -lt (9216 + $guestMiB)) { 'available RAM' }
    if (($samples.CommitFreeMiB | Measure-Object -Minimum).Minimum -lt (7168 + $guestMiB)) { 'commit headroom' }
    if (($samples.CpuPercent | Measure-Object -Average).Average -gt 40) { 'CPU load' }
    if (($samples.DiskIdlePercent | Measure-Object -Average).Average -lt 70) { 'disk load' }
)
[ordered]@{
    MeasuredUtc = [DateTime]::UtcNow.ToString('o')
    Host = $os.Caption
    Build = $os.BuildNumber
    Cpu = @($cpu | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,VirtualizationFirmwareEnabled,
        SecondLevelAddressTranslationExtensions,VMMonitorModeExtensions)
    HypervisorPresent = $system.HypervisorPresent
    VbsStatus = $security.VirtualizationBasedSecurityStatus
    Features = @($features | Select-Object Name,InstallState)
    Products = @($installed)
    Agents = @($busy)
    VisibleMiB = [math]::Floor($os.TotalVisibleMemorySize / 1024)
    FreeGiB_C = $free
    Samples = $samples
    GuestMiB = $guestMiB
    ResourceHolds = $hold
} | ConvertTo-Json -Depth 5
if ($hold.Count) { exit 2 }
