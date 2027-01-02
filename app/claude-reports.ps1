# Explicit local opt-in. Only the private host reads this pipe.
param([switch]$Worktree)
$ErrorActionPreference = "Stop"
$workspace = Read-Host "Dedicated Claude workspace ID (wrkspc_...)"
if ($workspace -cnotmatch '^wrkspc_[a-zA-Z0-9]{1,96}$') { throw "Invalid workspace ID." }
$secret = Read-Host "Anthropic Admin key for cost reports this session" -AsSecureString
try {
    $launch = @((Join-Path $PSScriptRoot "claude-trial.mjs"))
    if ($Worktree) { $launch += "--worktree" }
    $launch += "--reports"
    $credential = [System.Management.Automation.PSCredential]::new($workspace, $secret)
    @{workspace = $workspace; admin = $credential.GetNetworkCredential().Password} |
        ConvertTo-Json -Compress | & node.exe @launch
    if ($LASTEXITCODE -ne 0) { throw "Could not start Claude with cost reporting." }
} finally {
    $secret.Dispose()
}
