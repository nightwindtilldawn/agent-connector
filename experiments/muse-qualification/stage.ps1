# Public acquisition only. Never invoke the payload, an installer or a package script.
$ErrorActionPreference = 'Stop'
$pin = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'pins.json') -Raw | ConvertFrom-Json
$root = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('ac-muse-artifacts-' + [guid]::NewGuid()))
Write-Output $root.FullName
$client = [Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{
    UseCookies = $false
    UseDefaultCredentials = $false
    AllowAutoRedirect = $false
})
$client.DefaultRequestHeaders.UserAgent.ParseAdd('PackageVerifier/1.0')
$client.DefaultRequestHeaders.Accept.ParseAdd('application/json')

function Save-PinnedFile([uri] $uri, [string] $path, [long] $limit, [string] $hostName) {
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne $hostName -or $uri.UserInfo -or -not $uri.IsDefaultPort) {
        throw 'Unexpected download origin'
    }
    $clock = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(3))
    try {
        $result = $client.GetAsync($uri, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $clock.Token).GetAwaiter().GetResult()
        if ([int]$result.StatusCode -ne 200) { throw "HTTP $([int]$result.StatusCode) for $uri" }
        if ($result.Content.Headers.ContentLength -gt $limit) { throw 'Unexpected download size' }
        $stream = $result.Content.ReadAsStream()
        $out = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
        $buffer = [byte[]]::new(131072)
        while (($n = $stream.ReadAsync($buffer, 0, $buffer.Length, $clock.Token).GetAwaiter().GetResult()) -gt 0) {
            if ($out.Position + $n -gt $limit) { throw 'Download exceeded size limit' }
            $out.Write($buffer, 0, $n)
        }
    } finally {
        if ($out) { $out.Dispose() }
        if ($result) { $result.Dispose() }
        $clock.Dispose()
    }
}

function Get-PublisherEvidence([string] $payload) {
    $sig = Get-AuthenticodeSignature -LiteralPath $payload
    $cert = $sig.SignerCertificate
    if ($sig.Status -ne 'Valid' -or -not $cert -or
        $cert.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne 'Meta Platforms, Inc.') {
        throw "Publisher signature not confirmed ($($sig.Status))"
    }
    $chain = [Security.Cryptography.X509Certificates.X509Chain]::new($true)
    try {
        $chain.ChainPolicy.RevocationMode = 'Online'
        $chain.ChainPolicy.RevocationFlag = 'ExcludeRoot'
        $chain.ChainPolicy.UrlRetrievalTimeout = [TimeSpan]::FromSeconds(15)
        if (-not $chain.Build($cert)) { throw "Signer chain unconfirmed: $($chain.ChainStatus.Status -join ', ')" }
        Write-Output 'Windows signature valid. Meta signer chain accepted with online revocation policy.'
    } finally { $chain.Dispose() }
}

try {
    $manifest = Join-Path $root.FullName 'manifest.json'
    Save-PinnedFile $pin.manifest $manifest 65536 'lookaside.facebook.com'
    $readAt = [DateTimeOffset]::UtcNow.ToString('o')
    $sha = (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($sha -cne $pin.manifestSha256) { throw 'Release manifest digest mismatch' }
    $release = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    $win = $release.artifacts.x86_windows
    if ($release.version -cne $pin.release -or $release.checksum_algorithm -cne 'sha256' -or
        $release.msp_schema_fingerprint -cne $pin.fingerprint -or $win.url -cne $pin.cli.url -or
        $win.size -ne $pin.cli.size -or $win.checksum -cne $pin.cli.sha256) { throw 'Release manifest fields differ from pins' }
    Write-Output "Release manifest $readAt UTC SHA256 $sha"
    $payload = Join-Path $root.FullName 'windows.payload'
    Save-PinnedFile $win.url $payload $win.size 'lookaside.facebook.com'
    if ((Get-Item $payload).Length -ne $win.size -or (Get-FileHash $payload).Hash -ne $win.checksum) { throw 'CLI mismatch' }
    Get-PublisherEvidence $payload

    foreach ($pkg in $pin.packages) {
        $archive = Join-Path $root.FullName ([IO.Path]::GetFileName(([uri]$pkg.url).AbsolutePath))
        Save-PinnedFile $pkg.url $archive 20000000 'registry.npmjs.org'
        $sri = 'sha512-' + [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes($archive)))
        if ($sri -cne $pkg.integrity) { throw "SRI mismatch for $($pkg.name)" }
        Write-Output "$($pkg.name) verified"
    }

    foreach ($file in $pin.blobs.PSObject.Properties) {
        if ($file.Name -notmatch '^schema/msp/((stable|experimental)/msp\.schema\.json|transcripts/[a-z-]+/transcript\.ndjson)$') {
            throw 'Unexpected fixture name'
        }
        $uri = "https://raw.githubusercontent.com/meta-models/muse-code-sdk/$($pin.revision)/$($file.Name)"
        $target = Join-Path $root.FullName $file.Name
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        Save-PinnedFile $uri $target 1048576 'raw.githubusercontent.com'
        $data = [IO.File]::ReadAllBytes($target)
        $prefix = [Text.Encoding]::ASCII.GetBytes("blob $($data.Length)" + [char]0)
        $digest = [Convert]::ToHexString([Security.Cryptography.SHA1]::HashData([byte[]]($prefix + $data)))
        if ($digest -ne $file.Value) { throw "Upstream blob failed integrity check: $($file.Name)" }
    }
    Write-Output 'Two schemas and 14 transcript paths verified'
} finally { $client.Dispose() }
