# The signed Android release on Windows: build-scripts/android/README.md has each step and what it needs.
#   powershell -ExecutionPolicy Bypass -File build-scripts\android\ship.ps1   →   dist\android\paws-release-signed.apk
$ErrorActionPreference = "Stop"

foreach ($name in "ANDROID_HOME", "NDK_HOME") {
  if (-not [Environment]::GetEnvironmentVariable($name)) { throw "Set $name (build-scripts\android\README.md, step 1)." }
}
# The key (README step 2): PAWS_ANDROID_KEYSTORE and PAWS_ANDROID_KEY_ALIAS for a release key; unset, this machine's
# Android debug key, which signed the builds testers have now, so this build installs over them.
if (-not $env:PAWS_ANDROID_KEYSTORE) {
  $env:PAWS_ANDROID_KEYSTORE = Join-Path $env:USERPROFILE ".android\debug.keystore"
  $env:PAWS_ANDROID_KEY_ALIAS = "androiddebugkey"
  $env:PAWS_ANDROID_KEYSTORE_PASS = "android" # Android's published debug password, not a secret
  Write-Host "Signing with this machine's Android debug key (testing builds only; README step 2)."
}
if (-not $env:PAWS_ANDROID_KEY_ALIAS) { throw "Set PAWS_ANDROID_KEY_ALIAS to the release key's alias (README step 2)." }
if (-not (Test-Path $env:PAWS_ANDROID_KEYSTORE)) { throw "No keystore at $env:PAWS_ANDROID_KEYSTORE (README step 2)." }
# SQLCipher's vendored OpenSSL is compiled for the phone, and its build runs Perl (README step 1).
if (-not (Get-Command perl -ErrorAction SilentlyContinue)) { throw "Install Strawberry Perl: the phone's SQLCipher builds OpenSSL from source (README step 1)." }
$root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Set-Location $root
$tools = Get-ChildItem (Join-Path $env:ANDROID_HOME "build-tools") -Directory | Sort-Object { [version]($_.Name -replace "-.*", "") } | Select-Object -Last 1
$apksigner = Join-Path $tools.FullName "apksigner.bat"
$zipalign = Join-Path $tools.FullName "zipalign.exe"
if (-not (Test-Path $apksigner)) { throw "No apksigner in $($tools.FullName): install Android SDK build-tools." }

function Run($exe, [string[]]$arguments) {
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { throw "$exe failed (exit $LASTEXITCODE)." }
}

# 1. The Android project (once per checkout), then the release build. tauri.android.conf.json's beforeBuildCommand
#    packs Node, the phone bridge and the models first (scripts/prepare-android.mjs).
if (-not (Test-Path "frontend\src-tauri\gen\android")) { Run pnpm @("--filter", "frontend", "tauri", "android", "init", "--ci", "--skip-targets-install") }
Run pnpm @("--filter", "frontend", "tauri", "android", "build", "--apk", "--target", "aarch64")
$unsigned = "frontend\src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release-unsigned.apk"

# 2. Align, sign, verify. The password: PAWS_ANDROID_KEYSTORE_PASS if set, else apksigner asks; never an argument.
$out = "dist\android"
New-Item -ItemType Directory -Force $out | Out-Null
Run $zipalign @("-p", "-f", "4", $unsigned, "$out\aligned.apk")
$sign = @("sign", "--ks", $env:PAWS_ANDROID_KEYSTORE, "--ks-key-alias", $env:PAWS_ANDROID_KEY_ALIAS)
if ($env:PAWS_ANDROID_KEYSTORE_PASS) { $sign += @("--ks-pass", "env:PAWS_ANDROID_KEYSTORE_PASS") }
Run $apksigner ($sign + @("--out", "$out\paws-release-signed.apk", "$out\aligned.apk"))
Remove-Item -Force "$out\aligned.apk", "$out\paws-release-signed.apk.idsig" -ErrorAction SilentlyContinue
Run $apksigner @("verify", "--print-certs", "$out\paws-release-signed.apk")
(Get-FileHash -Algorithm SHA256 "$out\paws-release-signed.apk").Hash.ToLower()
