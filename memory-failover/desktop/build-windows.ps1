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
$setup = Join-Path $output 'Afterpage-0.1.6-Windows-x64-Setup.exe'
$previousTarget = $env:CARGO_TARGET_DIR
$previousFlags = $env:CARGO_ENCODED_RUSTFLAGS
Push-Location -LiteralPath $PSScriptRoot
try {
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
    if ((Get-Item -LiteralPath $program).VersionInfo.FileVersion -ne '0.1.6') { throw 'Version mismatch' }
    $payload = [IO.File]::ReadAllBytes($program)
    foreach ($encoding in @([Text.Encoding]::UTF8,[Text.Encoding]::Unicode)) {
        $text = $encoding.GetString($payload)
        foreach ($path in @($HOME, $root, $build)) {
            if ($text.Contains($path, [StringComparison]::OrdinalIgnoreCase)) { throw 'Local build path present' }
        }
    }
    & $nsis /WX /V2 "/DAPP_EXE=$program" "/DWEBVIEW=$boot" "/DOUTFILE=$setup" "$PSScriptRoot\setup.nsi"
    if ($LASTEXITCODE) { throw 'NSIS failed' }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $setup).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$setup.sha256", $hash + '  ' + [IO.Path]::GetFileName($setup) + [Environment]::NewLine, [Text.Encoding]::ASCII)
    Get-Item -LiteralPath $setup, "$setup.sha256"
} finally {
    Pop-Location
    $env:CARGO_TARGET_DIR = $previousTarget
    $env:CARGO_ENCODED_RUSTFLAGS = $previousFlags
}
