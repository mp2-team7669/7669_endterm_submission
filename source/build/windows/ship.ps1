# Build the shipped Windows test build of PAWS: the NSIS setup .exe and the MSI, each with a .sha256.
# The shared stage and check of `pnpm bundle` (scripts/bundle-docreader.mjs), a test build (PAWS_SHIP=1, feature
# ship-devtools: dev tools kept, no PR badge) with the release profile cut down so rustc fits in ~8 GB of free memory.
# Windows has no zkAPI route (the app hides it), so no build:routstr and no PAWS_ROUTSTR_* lines are needed.
# Close heavy apps (video editors, browsers, VS Code) first. build/windows/README.md has each step.
#
# Usage, from anywhere:
#   powershell -ExecutionPolicy Bypass -File build\windows\ship.ps1
#   $env:PAWS_BUILD_JOBS = 1; powershell -ExecutionPolicy Bypass -File build\windows\ship.ps1   # less memory (default 4)
$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Set-Location $root
$jobs = if ($env:PAWS_BUILD_JOBS) { $env:PAWS_BUILD_JOBS } else { "4" }

function Run($exe, [string[]]$arguments) {
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { throw "$exe failed (exit $LASTEXITCODE)." }
}

Write-Host "==> 1/4 stage the document reader, reminders daemon, Node bridge and paws-node"
Run node @("scripts/bundle-docreader.mjs", "--stage")

Write-Host "==> 2/4 tauri build (msi, nsis): shipped test build, dev tools kept, no PR badge"
# PAWS_SHIP + ship-devtools make the test build; the cargo settings trade speed for memory (full LTO with one codegen
# unit, or opt-level 3 on the app crate, runs rustc out of memory on a 16 GB laptop with other apps open).
$env:PAWS_SHIP = "1"
$env:CARGO_BUILD_JOBS = $jobs
$env:CARGO_PROFILE_RELEASE_LTO = "false"
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "256"
Run pnpm @("--filter", "frontend", "tauri", "build", "--config", "src-tauri/tauri.bundle.conf.json", "--bundles", "msi,nsis",
  "--features", "ship-devtools", "--", "-j", $jobs, "--config", "profile.release.package.frontend.opt-level=1")

Write-Host "==> 3/4 check the bundle (pinned reader files)"
Run node @("scripts/bundle-docreader.mjs", "--check")

Write-Host "==> 4/4 checksums"
$out = "frontend\src-tauri\target\release\bundle"
$files = @(Get-ChildItem "$out\nsis\*-setup.exe", "$out\msi\*.msi")
foreach ($file in $files) {
  $hash = (Get-FileHash -Algorithm SHA256 $file.FullName).Hash.ToLower()
  Set-Content -NoNewline -Encoding ascii "$($file.FullName).sha256" "$hash  $($file.Name)`n"
}

Write-Host "`nDone:"
foreach ($file in $files) { "{0}  ({1:N0} MB)" -f $file.FullName, ($file.Length / 1MB) }
Write-Host "`nInstall here: run the setup .exe, or  msiexec /i <the .msi>"
