// Windows DPAPI CurrentUser protects the stored keys at rest. This is not
// a sandbox against arbitrary code already running as that same user.
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const refused = () => new Error("The private API account store is unavailable.");

// Fixed scripts only. Neither process arguments nor the subprocess environment
// carry credentials. The pipe uses ASCII across Windows PowerShell code pages.
function invoke(script: string, input: string) {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !/^[A-Z]:\\/i.test(root)) throw refused();
  const cwd = join(root, "System32");
  const child = spawnSync(
    join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command", "$ErrorActionPreference='Stop'; " + script],
    {
      input,
      cwd,
      env: { SystemRoot: root, WINDIR: root, PATH: cwd },
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 32768,
      encoding: "ascii",
    },
  );
  if (child.error || child.status !== 0 || child.stderr || !child.stdout) throw refused();
  return child.stdout;
}

const prepare = `
$dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($dir))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'volume' }
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = [Security.Principal.SecurityIdentifier]
if (![IO.Directory]::Exists($dir)) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($owner)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  $null = [IO.Directory]::CreateDirectory($dir, $acl)
}
$acl = [IO.Directory]::GetAccessControl($dir)
$rules = $acl.GetAccessRules($true, $true, $sid)
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sid) -ne $owner -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference -ne $owner -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $rules[0].PropagationFlags -ne 'None') { throw 'permissions' }
foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($dir)) {
  if ([IO.File]::GetAttributes($entry) -band [IO.FileAttributes]::ReparsePoint) { throw 'redirect' }
  $rights = [IO.File]::GetAccessControl($entry).GetAccessRules($true, $true, $sid)
  if ($rights.Count -ne 1 -or $rights[0].IdentityReference -ne $owner -or $rights[0].AccessControlType -ne 'Allow') { throw 'permissions' }
}
[Console]::Write('private')
`;

export function accountFile(directory: string) {
  // The engine supplies its existing private data directory. Never change
  // permissions on an existing directory or follow a redirected vault.
  if (process.platform !== "win32" || !/^[A-Z]:\\/i.test(directory)) throw refused();
  const base = resolve(directory);
  if (realpathSync.native(base).toLowerCase() !== base.toLowerCase()) throw refused();
  const vault = join(base, "api-accounts");
  const entry = lstatSync(vault, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw refused();
  if (invoke(prepare, Buffer.from(vault).toString("base64")) !== "private" || realpathSync.native(vault).toLowerCase() !== vault.toLowerCase()) throw refused();
  const file = join(vault, "accounts.sqlite");
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw refused();
  return file;
}

const dpapi = `
[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
$operation, $binding, $value = [Console]::In.ReadToEnd().Split(':')
$bytes = [Convert]::FromBase64String($value)
$context = [Convert]::FromBase64String($binding)
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($operation -eq 'seal') {
  $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $context, $scope)
} elseif ($operation -eq 'open') {
  $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $context, $scope)
} else { throw 'operation' }
[Console]::Write([Convert]::ToBase64String($result))
`;

export function accountBinding(provider: string, id: string, purpose: "inference" | "reporting" | "usage") {
  return JSON.stringify(["agent-connector-api-v1", provider, id, purpose]);
}
export function protect(operation: "seal" | "open", binding: string, value: string): string {
  const data = operation === "seal" ? Buffer.from(value).toString("base64") : value;
  const output = invoke(dpapi, [operation, Buffer.from(binding).toString("base64"), data].join(":"));
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(output)) throw refused();
  return operation === "seal" ? output : Buffer.from(output, "base64").toString();
}
