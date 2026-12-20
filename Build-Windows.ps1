param([switch]$Dev, [switch]$Test)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
# Use an installed Rust toolchain, with the already provisioned local toolchain as a fallback.
if (!(Get-Command cargo -ErrorAction SilentlyContinue)) {
    $tooling = Join-Path $env:USERPROFILE 'Downloads\Sedona Cashier Offline App\tooling'
    if (Test-Path "$tooling\cargo\bin\cargo.exe") {
        $env:CARGO_HOME = "$tooling\cargo"
        $env:RUSTUP_HOME = "$tooling\rustup"
        $env:PATH = "$tooling\cargo\bin;$env:PATH"
    } else { throw 'Install Rust stable with the MSVC toolchain: https://v2.tauri.app/start/prerequisites/' }
}
if (!(Test-Path node_modules)) { & npm.cmd ci; if ($LASTEXITCODE) { exit $LASTEXITCODE } }
if ($Test) {
    & npm.cmd test; if ($LASTEXITCODE) { exit $LASTEXITCODE }
    & cargo test --manifest-path vendor/core/Cargo.toml --lib; if ($LASTEXITCODE) { exit $LASTEXITCODE }
    & cargo test --manifest-path crates/p-manage-ai/Cargo.toml --target-dir vendor/core/target; exit $LASTEXITCODE
}
if ($Dev) { & npm.cmd run tauri -- dev } else { & npm.cmd run tauri -- build }
exit $LASTEXITCODE
