# Run from a clean checkout using PowerShell 7, Rust MSVC and NSIS 3.13.
# The WebView2 bootstrapper must be obtained from Microsoft.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $WebView2Bootstrapper,
    [Parameter(Mandatory)] [string] $MakeNSIS,
    [string] $OutputDirectory = (Join-Path $PSScriptRoot 'target\installer')
)
$ErrorActionPreference = 'Stop'
$boot = (Resolve-Path -LiteralPath $WebView2Bootstrapper).Path
$nsis = (Resolve-Path -LiteralPath $MakeNSIS).Path
$signature = Get-AuthenticodeSignature -LiteralPath $boot
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )CN=Microsoft Corporation(,|$)') {
    throw 'Expected a valid Microsoft-signed WebView2 bootstrapper.'
}
$output = [IO.Path]::GetFullPath($OutputDirectory)
[void][IO.Directory]::CreateDirectory($output)
$build = Join-Path $output 'build'
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$target = 'x86_64-pc-windows-msvc'
$setup = Join-Path $output 'Afterpage-0.2.0-Windows-x64-Setup.exe'
$previousTarget = $env:CARGO_TARGET_DIR
$previousFlags = $env:CARGO_ENCODED_RUSTFLAGS
Push-Location -LiteralPath $PSScriptRoot
try {
    # Re-use verified artifacts across builds. No user profile data is copied.
    function Get-VerifiedFile([string]$Name,[string]$Uri,[string]$Digest) {
        $file = Join-Path $output $Name
        if (!(Test-Path -LiteralPath $file)) { Invoke-WebRequest -Uri $Uri -OutFile $file }
        if ((Get-FileHash -LiteralPath $file).Hash -ne $Digest) { throw "Invalid hash for $Name" }
        return $file
    }
    $node = Get-VerifiedFile 'node.exe' 'https://nodejs.org/dist/v24.22.3/win-x64/node.exe' '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
    $nodeLicense = Get-VerifiedFile 'Node-LICENSE.txt' 'https://raw.githubusercontent.com/nodejs/node/v24.22.3/LICENSE' '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace'
    $zip = Get-VerifiedFile 'aim-3.7.5.zip' 'https://github.com/akitaonrails/ai-memory/releases/download/v3.7.5/ai-memory-windows-x86_64.zip' '993a35603df975c4e7bcde4d197a2ebff5b2acf598227c258b81f523e2b66b74'
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($item in @(@('ai-memory.exe','aim-ai-memory.exe','5ab938e67102ec64d93df1665a4b9eeb602484b2df34ee16e83a4b2ba8568a2e'),
                            @('LICENSE','aim-LICENSE.txt','18332c61780ce8e694d4fa330770cd4d8c85e33f47ac13a80d72d70bb032ae72'))) {
            $dest = Join-Path $output $item[1]
            $entry = @($archive.Entries | Where-Object Name -eq $item[0])
            if ($entry.Count -ne 1) { throw 'ai-memory archive layout changed' }
            if (!(Test-Path -LiteralPath $dest)) { [IO.Compression.ZipFileExtensions]::ExtractToFile($entry[0],$dest) }
            if ((Get-FileHash -LiteralPath $dest).Hash -ne $item[2]) { throw 'Unexpected ai-memory file' }
        }
    } finally { $archive.Dispose() }
    $env:CARGO_TARGET_DIR = $build
    $env:CARGO_ENCODED_RUSTFLAGS = @(
        '-Ctarget-feature=+crt-static', '-Cdebuginfo=0',
        "--remap-path-prefix=$HOME=/build/home",
        ("--remap-path-prefix=" + $HOME.Replace('\','/') + "=/build/home"),
        "--remap-path-prefix=$root=/src/afterpage",
        "--remap-path-prefix=$build=/build/afterpage"
    ) -join [char]31
    cargo test --release --locked --target $target -j 2
    if ($LASTEXITCODE) { throw 'Rust tests failed' }
    cargo build --release --locked --target $target -j 2
    if ($LASTEXITCODE) { throw 'Release build failed' }
    $program = Join-Path $build "$target\release\MemoryDesk.exe"
    if ((Get-Item -LiteralPath $program).VersionInfo.FileVersion -ne '0.2.0') { throw 'Version mismatch' }
    $payload = [IO.File]::ReadAllBytes($program)
    foreach ($encoding in @([Text.Encoding]::UTF8,[Text.Encoding]::Unicode)) {
        $text = $encoding.GetString($payload)
        foreach ($path in @($HOME, $root, $build)) {
            if ($text.Contains($path, [StringComparison]::OrdinalIgnoreCase)) { throw 'Local build path present' }
        }
    }
    & $nsis /WX /V2 "/DAPP_EXE=$program" "/DWEBVIEW=$boot" "/DNODE_EXE=$node" "/DNODE_LICENSE=$nodeLicense" "/DAIM_EXE=$output\aim-ai-memory.exe" "/DAIM_LICENSE=$output\aim-LICENSE.txt" "/DOUTFILE=$setup" "$PSScriptRoot\setup.nsi"
    if ($LASTEXITCODE) { throw 'NSIS failed' }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $setup).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$setup.sha256", $hash + '  ' + [IO.Path]::GetFileName($setup) + [Environment]::NewLine, [Text.Encoding]::ASCII)
    Get-Item -LiteralPath $setup, "$setup.sha256"
} finally {
    Pop-Location
    $env:CARGO_TARGET_DIR = $previousTarget
    $env:CARGO_ENCODED_RUSTFLAGS = $previousFlags
}
