# PowerShell 7.4+ and Node 24. Pass a disposable stage.ps1 directory.
param([Parameter(Mandatory)][string] $Stage)
$ErrorActionPreference = 'Stop'
$Stage = (Resolve-Path -LiteralPath $Stage).Path
$root = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('ac-muse-check-' + [guid]::NewGuid()))).FullName
$pin = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'pins.json') -Raw | ConvertFrom-Json
function Assert-ArchiveIntegrity([byte[]] $bytes, $package) {
    $sri = 'sha512-' + [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData($bytes))
    if ($sri -cne $package.integrity) { throw "Unexpected archive for $($package.name)" }
}
function Assert-CliIntegrity([string] $path) {
    if ((Get-Item -LiteralPath $path).Length -ne $pin.cli.size -or
        (Get-FileHash -LiteralPath $path).Hash -ne $pin.cli.sha256) { throw 'CLI drift' }
}
function Test-InvalidArtifacts {
    $invalid = Join-Path $root 'temp/invalid.payload'
    [IO.File]::WriteAllBytes($invalid, [byte[]](1,2,3))
    try { Assert-CliIntegrity $invalid; throw 'Invalid CLI accepted' }
    catch { if ($_.Exception.Message -ne 'CLI drift') { throw } }
    try { Assert-ArchiveIntegrity ([byte[]](1,2,3)) $pin.packages[0]; throw 'Invalid archive accepted' }
    catch { if ($_.Exception.Message -ne 'Unexpected archive for @muse-code/sdk') { throw } }
    Write-Output 'Rejected malformed CLI and SDK fixtures'
}
function Read-MusePackage($package) {
    if ($package.name -cnotin '@muse-code/sdk','esbuild','@esbuild/win32-x64') { throw 'Unexpected package name' }
    $file = Join-Path $Stage ([IO.Path]::GetFileName(([uri]$package.url).AbsolutePath))
    $bytes = [IO.File]::ReadAllBytes($file)
    Assert-ArchiveIntegrity $bytes $package

    # Only copy regular files after checking integrity. No npm hooks or package code.
    $dest = Join-Path $root "node_modules/$($package.name)"
    $gzip = [IO.Compression.GZipStream]::new([IO.MemoryStream]::new($bytes), [IO.Compression.CompressionMode]::Decompress)
    $tar = [System.Formats.Tar.TarReader]::new($gzip)
    try {
        while ($null -ne ($entry = $tar.GetNextEntry())) {
            if ($entry.EntryType -ne 'RegularFile' -or $entry.Name -cnotmatch '^package/([a-zA-Z0-9_-][a-zA-Z0-9._-]*/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$') {
                throw 'Unexpected archive member'
            }
            $path = Join-Path $dest $entry.Name.Substring(8)
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
            $output = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
            try { $entry.DataStream.CopyTo($output) } finally { $output.Dispose() }
        }
    } finally { $tar.Dispose(); $gzip.Dispose() }
}
try {
    foreach ($folder in 'bin','workspace','test-state','profile','temp') {
        New-Item -ItemType Directory -Path (Join-Path $root $folder) | Out-Null
    }
    Test-InvalidArtifacts
    $manifest = Join-Path $Stage 'manifest.json'
    if ((Get-FileHash -LiteralPath $manifest).Hash -ne $pin.manifestSha256) { throw 'Manifest drift' }
    Copy-Item -LiteralPath $manifest -Destination $root
    $cli = Join-Path $root 'bin/muse.exe'
    Copy-Item -LiteralPath (Join-Path $Stage 'windows.payload') -Destination $cli
    Assert-CliIntegrity $cli
    [Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($cli).Subject
    foreach ($package in $pin.packages) { Read-MusePackage $package }
    foreach ($name in 'pins.json','replay.mjs','../../src/knowledge/qualified-builds.ts') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $root
    }
    foreach ($prop in $pin.blobs.PSObject.Properties) {
        if ($prop.Name -notmatch '^schema/msp/((stable|experimental)/msp\.schema\.json|transcripts/[a-z-]+/transcript\.ndjson)$') {
            throw 'Unexpected fixture path'
        }
        $target = Join-Path $root $prop.Name
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        Copy-Item -LiteralPath (Join-Path $Stage $prop.Name) -Destination $target
    }

    # The two local fixture processes exchange only a synthetic checkpoint.
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    foreach ($phase in 'inspect','recover') {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $node
        $start.WorkingDirectory = Join-Path $root 'workspace'
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.Environment.Clear()
        $start.Environment['SystemRoot'] = $env:SystemRoot
        $start.Environment['PATH'] = Join-Path $root 'bin'
        foreach ($key in 'HOME','USERPROFILE','LOCALAPPDATA','APPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME') {
            $start.Environment[$key] = Join-Path $root 'profile'
        }
        foreach ($key in 'TEMP','TMP') { $start.Environment[$key] = Join-Path $root 'temp' }
        foreach ($arg in '--permission',"--allow-fs-read=$root","--allow-fs-write=$root\test-state",(Join-Path $root 'replay.mjs'),$phase) {
            $start.ArgumentList.Add($arg)
        }
        $proc = [Diagnostics.Process]::Start($start)
        if (-not $proc.WaitForExit(30000)) { $proc.Kill(); $proc.WaitForExit(); throw 'Fixture timeout' }
        if ($proc.ExitCode -ne 0) { throw "Fixture rejected $phase" }
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if ($resolved -ne $root -or [IO.Path]::GetDirectoryName($resolved) -ne $temp -or
        [IO.Path]::GetFileName($resolved) -notmatch '^ac-muse-check-[a-f0-9-]{36}$') { throw 'Unexpected cleanup path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
    if (Test-Path -LiteralPath $resolved) { throw 'Fixture cleanup failed' }
    Write-Output 'Temporary fixture layout removed'
}
