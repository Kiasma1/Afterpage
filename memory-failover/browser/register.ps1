[CmdletBinding(SupportsShouldProcess=$true)]
param(
    [Parameter(Mandatory=$true)][ValidateSet('Chrome','Edge')][string]$Browser,
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId='fbikghfbmplifnpecnpimknacgphccme',
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$ExtensionId = $ExtensionId.ToLowerInvariant()
if (-not $Uninstall) {
    $extension = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'extension\manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = $sha.ComputeHash([Convert]::FromBase64String($extension.key)) } finally { $sha.Dispose() }
    $expectedId = -join @(foreach ($byte in $digest[0..15]) {
        [char](97 + ($byte -shr 4))
        [char](97 + ($byte -band 15))
    })
    if ($expectedId -cne $ExtensionId) { throw 'Extension ID does not match the bundled manifest.' }
}
$vendor = if ($Browser -eq 'Chrome') {'Google\Chrome'} else {'Microsoft\Edge'}
$name = 'local.memory_failover'
$registry = "Software\$vendor\NativeMessagingHosts\$name"
$folder = Join-Path $env:LOCALAPPDATA "MemoryFailover\$Browser-$ExtensionId"
$manifest = Join-Path $folder "$name.json"
$launcher = Join-Path $folder 'start.cmd'
$root = [Microsoft.Win32.Registry]::CurrentUser
$current = $root.OpenSubKey($registry)
if ($current) {
    try { $value = $current.GetValue('') } finally { $current.Close() }
    if ($value -and $value -ne $manifest) { throw 'Another native host is already registered. Check the browser and extension ID.' }
}
if ($Uninstall) {
    if ($current -and $value -eq $manifest -and $PSCmdlet.ShouldProcess($registry,'Unregister native messaging host')) {
        $key = $root.OpenSubKey($registry,$true)
        try { $key.DeleteValue('',$false) } finally { $key.Close() }
    }
    Write-Output 'Registration disabled. The launcher and manifest remain in the following directory:'
    Write-Output $folder
    return
}
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeInfo = Get-Item -LiteralPath $node
if ($nodeInfo.LinkType -eq 'SymbolicLink') { $node = @($nodeInfo.Target)[0] }
$deployed = Join-Path $HOME '.memory-failover'
$script = Join-Path $deployed 'memory.cjs'
foreach ($file in @($node,$script)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing runtime file: $file" }
}
foreach ($entry in @($deployed,$script,$node,(Split-Path -Parent $folder),$folder,$launcher,$manifest)) {
    if ((Test-Path -LiteralPath $entry) -and ((Get-Item -Force -LiteralPath $entry).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing a redirected runtime path: $entry"
    }
}
foreach ($path in @($node,$script,$launcher)) {
    if ($path -notmatch '^[A-Z]:\\' -or $path -match '[%"\r\n!]') { throw 'Choose a local drive path without percent, quote, exclamation mark or newline characters.' }
}
if (-not $PSCmdlet.ShouldProcess($registry,"Register $ExtensionId using $node and $script")) { return }
$utf8 = New-Object System.Text.UTF8Encoding($false)
$cmd = "@echo off`r`n@chcp 65001 >nul 2>&1`r`n`"$node`" `"$script`" native`r`n"
$data = [ordered]@{
    name=$name
    description='Project memory handoff'
    path=$launcher
    type='stdio'
    allowed_origins=@("chrome-extension://$ExtensionId/")
}
$files = [ordered]@{}
$files[$launcher] = $cmd
$files[$manifest] = ($data | ConvertTo-Json -Depth 4 -Compress)
foreach ($file in $files.Keys) {
    if ([IO.File]::Exists($file) -and [IO.File]::ReadAllText($file) -cne $files[$file]) {
        throw "Existing host file differs. Back up and review it before registration: $file"
    }
}
$null = [IO.Directory]::CreateDirectory($folder)
foreach ($file in $files.Keys) {
    if ([IO.File]::Exists($file)) { continue }
    $tmp = Join-Path $folder ([IO.Path]::GetRandomFileName())
    [IO.File]::WriteAllText($tmp,$files[$file],$utf8)
    [IO.File]::Move($tmp,$file)
}
$key = $root.CreateSubKey($registry)
try { $key.SetValue('',$manifest,[Microsoft.Win32.RegistryValueKind]::String) } finally { $key.Close() }
Write-Output "Registered for $Browser (current user only). Reload the extension after changes."
