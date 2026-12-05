<#
  PAWS one-time machine setup for Windows.

  Installs what pnpm cannot install by itself:
    Microsoft C++ Build Tools, WebView2, Git LFS, Strawberry Perl (SQLCipher's OpenSSL build),
    Rust (MSVC, + rustfmt, clippy, the document reader's cross-check targets), pnpm, uv, gitleaks
    (CI secret scan), ffmpeg (voice input), the document reader's PDFium + OCR files,
  then installs all project dependencies (JS, Rust crates, Python), builds
  the terminal harness's storage helper, and checks the local security models (tracked in git).

  Usage:   pnpm bootstrap
           (or: powershell -ExecutionPolicy Bypass -File scripts\bootstrap.ps1)
  Options: -AppOnly      only what's needed to run the app (no Python/training, no training
                         files checked out, only the app's LFS model files downloaded)
           -SkipSystem   don't install system tools with winget
           -SkipPython   don't set up training\ (Python)
           -Yes          don't ask before installing (never downloads models: they need a typed yes)

  Safe to run again: anything already installed is skipped.
  Kept ASCII-only and compatible with Windows PowerShell 5.1.
#>
[CmdletBinding()]
param(
  [switch]$SkipSystem,
  [switch]$SkipPython,
  [switch]$AppOnly,
  [switch]$Yes
)

$ErrorActionPreference = 'Stop'
if ($AppOnly) { $SkipPython = $true }
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

# ------------------------------------------------------------------ helpers
function Step([string]$m) { Write-Host ''; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m)   { Write-Host "    [ok] $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "    [!]  $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host ''; Write-Host "[x] $m" -ForegroundColor Red; exit 1 }
function Have([string]$c) { return [bool](Get-Command $c -ErrorAction SilentlyContinue) }

function Confirm-Step([string]$q) {
  if ($Yes) { return $true }
  $r = Read-Host "    $q [Y/n]"
  return ($r -eq '' -or $r -match '^[Yy]')
}

# Run a native command quietly and report success, without PowerShell 5.1
# turning its stderr output into a terminating error.
function Test-Native([scriptblock]$Block) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Block *> $null; return ($LASTEXITCODE -eq 0) }
  catch { return $false }
  finally { $ErrorActionPreference = $old }
}

# Run a native command and stop the script if it fails.
function Invoke-Checked([string]$File, [string[]]$ArgList) {
  & $File @ArgList
  if ($LASTEXITCODE -ne 0) { Fail "$File $($ArgList -join ' ') failed (exit code $LASTEXITCODE)" }
}

# Installers update PATH in the registry, not in this session. Reload it.
function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user    = [Environment]::GetEnvironmentVariable('Path', 'User')
  $extra   = @("$env:USERPROFILE\.cargo\bin", "$env:USERPROFILE\.local\bin", "$env:LOCALAPPDATA\pnpm")
  # Merge rather than replace, so session-only entries (fnm, Volta, nvm) survive
  $parts = @($env:Path -split ';') + @($machine -split ';') + @($user -split ';') + $extra
  $env:Path = (($parts | Where-Object { $_ }) | Select-Object -Unique) -join ';'
}

function Install-Winget([string]$Id, [string[]]$Extra = @()) {
  if (-not (Have 'winget')) {
    Fail "winget not found. Install 'App Installer' from the Microsoft Store, then re-run."
  }
  $a = @('install', '--id', $Id, '-e', '--source', 'winget',
         '--accept-source-agreements', '--accept-package-agreements') + $Extra
  & winget @a
  $code = $LASTEXITCODE
  Update-SessionPath
  return ($code -eq 0)
}

# uv: the training environment and the Prompt Guard export
function Ensure-Uv {
  if (-not (Have 'uv')) {
    Warn 'uv not found; installing'
    $ok = $false
    if (Have 'winget') { $ok = Install-Winget 'astral-sh.uv' }
    if (-not $ok -or -not (Have 'uv')) {
      Invoke-RestMethod 'https://astral.sh/uv/install.ps1' | Invoke-Expression
      Update-SessionPath
    }
  }
  if (-not (Have 'uv')) { Fail 'uv still not found. See https://docs.astral.sh/uv/ and re-run.' }
  Ok "$(uv --version)"
}

# ------------------------------------------------------------------ detection
$Arch = $env:PROCESSOR_ARCHITECTURE   # AMD64 or ARM64
$VsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'

function Test-Msvc {
  if (-not (Test-Path $VsWhere)) { return $false }
  $component = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
  if ($Arch -eq 'ARM64') { $component = 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
  $path = & $VsWhere -products * -requires $component -property installationPath
  return [bool]$path
}

# SQLCipher's vendored OpenSSL needs a native Windows Perl; Git for Windows' MSYS perl does not work
function Test-WinPerl {
  if (-not (Have 'perl')) { return $false }
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { return ((perl -e 'print $^O' 2>$null) -eq 'MSWin32') } finally { $ErrorActionPreference = $old }
}

function Get-WebView2Version {
  $guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  $keys = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$guid",
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$guid",
    "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$guid"
  )
  foreach ($k in $keys) {
    try {
      $v = (Get-ItemProperty -Path $k -Name pv -ErrorAction Stop).pv
      if ($v -and $v -ne '0.0.0.0') { return $v }
    } catch { }
  }
  return $null
}

Update-SessionPath
$mode = ''; if ($AppOnly) { $mode = ', app only' }
Step "PAWS setup (Windows $Arch, PowerShell $($PSVersionTable.PSVersion)$mode)"

# ------------------------------------------------------------------ Node + pnpm
Step 'Node.js and pnpm'
if (-not (Have 'node')) {
  Fail 'Node.js is not installed. Install Node 24.5+ (winget install OpenJS.NodeJS), open a new terminal, then re-run.'
}
$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
# 24.5+: the Routstr route's driver runs with --use-env-proxy (backend\src\llm\routstr.ts)
& node -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>24||(a===24&&b>=5)?0:1)"
if ($LASTEXITCODE -ne 0) { Fail "Node $(node -v) is too old; PAWS needs Node 24.5 or newer (winget install OpenJS.NodeJS)." }
Ok "node $(node -v)"

# pnpm version comes from package.json "packageManager" so everyone matches
$pnpmSpec = node -p "require('./package.json').packageManager || 'pnpm@latest'"
if (-not (Have 'pnpm')) {
  # Corepack is no longer bundled with Node 25+, so install pnpm directly.
  Warn "pnpm not found; installing $pnpmSpec"
  if (-not (Test-Native { npm install -g $pnpmSpec })) {
    Warn "npm global install failed; using pnpm's standalone installer"
    $env:PNPM_VERSION = $pnpmSpec -replace '^pnpm@', ''
    Invoke-WebRequest 'https://get.pnpm.io/install.ps1' -UseBasicParsing | Invoke-Expression
  }
  Update-SessionPath
}
if (-not (Have 'pnpm')) { Fail "pnpm still not found. Install it manually: npm install -g $pnpmSpec" }
Ok "pnpm $(pnpm -v)"

# ------------------------------------------------------------------ System tools
if (-not $SkipSystem) {
  Step 'System tools for Tauri (winget)'

  # Microsoft C++ Build Tools, "Desktop development with C++" workload
  if (Test-Msvc) {
    Ok 'Microsoft C++ Build Tools'
  } else {
    Warn 'Microsoft C++ Build Tools (Desktop development with C++) not found'
    if (Confirm-Step 'Install them now? (about 5 GB; a Windows admin prompt will appear)') {
      $override = '--passive --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
      if ($Arch -eq 'ARM64') { $override += ' --add Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
      $installed = Install-Winget 'Microsoft.VisualStudio.BuildTools' @('--override', $override)
      if (-not $installed -and -not (Test-Msvc)) {
        Warn 'Visual Studio 2026 Build Tools not available; trying 2022'
        $null = Install-Winget 'Microsoft.VisualStudio.2022.BuildTools' @('--override', $override)
      }
      if (Test-Msvc) { Ok 'Microsoft C++ Build Tools installed' }
      else { Warn 'Build Tools still not detected. Install them manually and pick "Desktop development with C++".' }
    } else {
      Warn 'skipped; the Rust build will fail until the C++ Build Tools are installed'
    }
  }

  # WebView2 runtime (preinstalled on Windows 11 and recent Windows 10)
  $wv = Get-WebView2Version
  if ($wv) {
    Ok "WebView2 $wv"
  } else {
    Warn 'WebView2 runtime not found; installing'
    $null = Install-Winget 'Microsoft.EdgeWebView2Runtime'
    if (Get-WebView2Version) { Ok 'WebView2 installed' } else { Warn 'WebView2 still not detected' }
  }

  # Strawberry Perl (builds OpenSSL for the encrypted SQLCipher storage)
  if (Test-WinPerl) {
    Ok 'Perl (Windows)'
  } else {
    Warn 'Strawberry Perl not found; installing (the SQLCipher build needs it)'
    $null = Install-Winget 'StrawberryPerl.StrawberryPerl'
    if (Test-WinPerl) { Ok 'Strawberry Perl installed' } else { Warn 'Perl still not detected; the Rust build of the storage will fail' }
  }

  # Git LFS (normally included with Git for Windows)
  if (Test-Native { git lfs version }) {
    Ok 'Git LFS'
  } else {
    Warn 'Git LFS not found; installing'
    $null = Install-Winget 'GitHub.GitLFS'
  }
} else {
  Warn 'skipping system tools (-SkipSystem)'
}

# ------------------------------------------------------------------ Rust
Step 'Rust (MSVC toolchain)'
if (-not (Have 'rustup')) {
  Warn 'Rust not found; installing rustup'
  $ok = $false
  if (Have 'winget') { $ok = Install-Winget 'Rustlang.Rustup' }
  if (-not $ok -or -not (Have 'rustup')) {
    $target = 'x86_64'
    if ($Arch -eq 'ARM64') { $target = 'aarch64' }
    $exe = Join-Path $env:TEMP 'rustup-init.exe'
    Invoke-WebRequest "https://win.rustup.rs/$target" -OutFile $exe -UseBasicParsing
    Invoke-Checked $exe @('-y', '--default-toolchain', 'stable-msvc')
    Update-SessionPath
  }
}
if (-not (Have 'rustup')) { Fail 'rustup still not found. Install Rust from https://rustup.rs and re-run.' }
# Tauri on Windows needs the MSVC toolchain, not the GNU one
Invoke-Checked 'rustup' @('default', 'stable-msvc')
Ok "$(rustc -V)"
if (-not $AppOnly) {
  # the CI gate (python .github/ci.py) runs cargo fmt --check and clippy
  if (Test-Native { rustup component add rustfmt clippy }) { Ok 'rustfmt + clippy' }
  else { Warn 'could not add rustfmt/clippy (rustup component add rustfmt clippy)' }
  # the CI gate also cargo-checks paws-docreader's macOS / Windows / Linux sandbox code on every OS
  # (docs/tasks/document-attachments.md §10.1); the host's own target is already there
  $docTargets = @('x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc', 'aarch64-apple-darwin', 'x86_64-apple-darwin')
  if (Test-Native { rustup target add @docTargets }) { Ok "Rust targets for the document reader's cross-checks" }
  else { Warn "could not add the cross-check targets (rustup target add $($docTargets -join ' '))" }
}

# ------------------------------------------------------------------ App-only: hide training\ from the checkout
if ($AppOnly -and (Test-Path '.git')) {
  Step 'App-only checkout (training\ not needed)'
  # training\src stays: the Prompt Guard export (pnpm harness models pull guard) runs from it
  # models\: the security models (Prompt Guard, tool guard, alignment judge); ZKRoutstr-API\: the zkAPI route's pins
  $dirs = @('frontend', 'backend', 'scripts', 'docs', '.github', 'training/src', 'models', 'ZKRoutstr-API') | Where-Object { Test-Path $_ }
  $null = Test-Native { git sparse-checkout init --cone }
  Invoke-Checked 'git' (@('sparse-checkout', 'set') + $dirs)
  Ok "checked out: $($dirs -join ', ') (+ root files); undo with: git sparse-checkout disable"
}

# ------------------------------------------------------------------ Git LFS
Step 'Git LFS'
if (Test-Native { git lfs version }) {
  Invoke-Checked 'git' @('lfs', 'install', '--skip-repo')
  if (git remote) {
    if ($AppOnly) {
      if (-not (Test-Native { git lfs pull --include="backend/assets/**,frontend/**,models/**" })) { Warn 'git lfs pull failed; app model files may be missing' }
    } else {
      if (-not (Test-Native { git lfs pull })) { Warn 'git lfs pull failed; model files may be missing' }
    }
  }
  Ok 'git lfs ready'
} else {
  Warn 'Git LFS not installed; large model files will not download'
}
# ------------------------------------------------------------------ JS dependencies
Step 'JavaScript dependencies (pnpm install)'
Invoke-Checked 'pnpm' @('install')
Ok 'workspace installed'

# ------------------------------------------------------------------ Rust crates
if (Test-Path 'frontend\src-tauri\Cargo.toml') {
  Step "Rust crates (download only; first build happens on 'pnpm dev')"
  Invoke-Checked 'cargo' @('fetch', '--manifest-path', 'frontend\src-tauri\Cargo.toml')
  Ok 'crates downloaded'
  if (-not $AppOnly) {
    # encrypted storage for `pnpm harness` (same command as backend/cli/harness/storage.ts BUILD_COMMAND)
    Step 'Terminal harness storage helper (paws-storage)'
    Push-Location 'frontend\src-tauri'
    try { & cargo build --profile harness --bin paws-storage; $built = ($LASTEXITCODE -eq 0) } finally { Pop-Location }
    if ($built) { Ok 'built' }
    else { Warn "build failed; 'pnpm harness' will ask you to build it (cargo build --profile harness --bin paws-storage)" }
  }
}

# ------------------------------------------------------------------ Python (training)
if (-not $SkipPython -and (Test-Path 'training\pyproject.toml')) {
  Step 'Python training environment (uv)'
  Ensure-Uv
  Push-Location 'training'
  try { Invoke-Checked 'uv' @('sync') } finally { Pop-Location }
  Ok 'training\.venv ready'
} elseif ($SkipPython) {
  Warn 'skipping Python (-SkipPython)'
}

# ------------------------------------------------------------------ CI tools
if (-not $AppOnly) {
  Step 'CI gate tools (python .github/ci.py)'
  if (Test-Native { python --version }) { Ok "$(python --version)" } else { Warn 'Python not found; the CI gate needs it (winget install Python.Python.3.13)' }
  if (Have 'gitleaks') {
    Ok 'gitleaks'
  } elseif (-not $SkipSystem -and (Have 'winget')) {
    if (Install-Winget 'Gitleaks.Gitleaks') { Ok 'gitleaks installed' } else { Warn 'gitleaks not installed; the CI secret scan is skipped' }
  } else {
    Warn 'gitleaks not installed; the CI secret scan is skipped (winget install Gitleaks.Gitleaks)'
  }
}

# ------------------------------------------------------------------ Voice input tools
# /voice in the terminal harness: whisper.cpp (whisper-cli) transcribes, ffmpeg records and converts.
# Not needed for the app, so -AppOnly skips them (docs/voice-input.md). On Windows /voice also needs
# PAWS_VOICE_INPUT set to the microphone's dshow device name.
if (-not $AppOnly) {
  Step 'Voice input tools (whisper.cpp + ffmpeg; /voice in pnpm harness)'
  $whisperLocal = Join-Path $Root 'models\whisper\bin\whisper-cli.exe'
  $whisperBin = if ($env:PAWS_WHISPER_BIN) { $env:PAWS_WHISPER_BIN } elseif (Test-Path $whisperLocal) { $whisperLocal } else { 'whisper-cli' }
  if ((Have $whisperBin) -or (Test-Path $whisperBin)) {
    Ok "whisper.cpp ($whisperBin)"
  } elseif (-not $SkipSystem -and ($Arch -ne 'ARM64') -and (Confirm-Step 'Download whisper.cpp (whisper-bin-x64.zip v1.8.3) into models\whisper\bin for voice input?')) {
    $zipAsset = if ([Environment]::Is64BitOperatingSystem) { 'whisper-bin-x64.zip' } else { 'whisper-bin-Win32.zip' }
    $zipPath = Join-Path $env:TEMP $zipAsset
    $extractDir = Join-Path $env:TEMP 'paws-whisper-extract'
    try {
      Invoke-WebRequest "https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.3/$zipAsset" -OutFile $zipPath -UseBasicParsing
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $extractDir
      Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
      $binDir = Join-Path $Root 'models\whisper\bin'
      New-Item -ItemType Directory -Force -Path $binDir | Out-Null
      Get-ChildItem -Path $extractDir -Recurse -File | Where-Object { $_.Extension -in '.exe', '.dll' } | Copy-Item -Destination $binDir -Force
      if (Test-Path (Join-Path $binDir 'whisper-cli.exe')) { Ok "whisper.cpp installed ($binDir)" } else { Warn 'whisper.cpp archive did not contain whisper-cli.exe' }
    } catch {
      Warn "whisper.cpp download failed ($($_.Exception.Message)); download manually from github.com/ggml-org/whisper.cpp/releases into models\whisper\bin"
    } finally {
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $extractDir, $zipPath
    }
  } else {
    Warn 'whisper.cpp not found: download a Windows build from github.com/ggml-org/whisper.cpp/releases into models\whisper\bin (or put whisper-cli.exe on PATH)'
  }
  if (Have 'ffmpeg') {
    Ok 'ffmpeg'
  } elseif (-not $SkipSystem -and (Have 'winget') -and (Confirm-Step 'Install ffmpeg with winget for voice input?')) {
    if (Install-Winget 'Gyan.FFmpeg') { Ok 'ffmpeg installed' } else { Warn 'ffmpeg not installed (winget install Gyan.FFmpeg)' }
  } else {
    Warn 'ffmpeg not installed; voice input needs it (winget install Gyan.FFmpeg)'
  }
}

# ------------------------------------------------------------------ Tor (the chat's model route)
# The Routstr route (NEAR AI · zkAPI, the default model) runs tor as a private process (backend\src\llm\routstrTor.ts).
# Windows has no packaged tor, so this fetches the Tor Project's Expert Bundle, pinned by SHA-256 (from the release's
# sha256sums-signed-build.txt), into backend\native\tor (gitignored), where the sidecar looks first. PAWS_TOR_BIN
# points at another tor.exe. Bump TorVersion and both hashes together.
Step "Tor (the chat's NEAR AI route)"
$TorVersion = '16.0.3'
$TorBundles = @{
  'x86_64' = 'b70cabe2b93b5b1fd144466e42afaabe7a1a470228912657b3b5776e9cb7a9f1'
  'i686'   = '16fe131475eec3aad362287d6a236bb73d88549cfb86a721c3c20550b2162418'
}
$torDir = Join-Path $Root 'backend\native\tor'
$torExe = Join-Path $torDir 'tor.exe'
if ($env:PAWS_TOR_BIN) {
  Ok "tor (PAWS_TOR_BIN: $env:PAWS_TOR_BIN)"
} elseif (Test-Path $torExe) {
  Ok "tor ($torExe)"
} elseif (-not $SkipSystem -and (Confirm-Step "Download the Tor Expert Bundle $TorVersion (~12 MB) into backend\native\tor?")) {
  # ARM64 Windows runs the x86_64 build under emulation.
  $torArch = if ([Environment]::Is64BitOperatingSystem) { 'x86_64' } else { 'i686' }
  $torName = "tor-expert-bundle-windows-$torArch-$TorVersion.tar.gz"
  $torTgz = Join-Path $env:TEMP $torName
  $torExtract = Join-Path $env:TEMP 'paws-tor-extract'
  try {
    Invoke-WebRequest "https://archive.torproject.org/tor-package-archive/torbrowser/$TorVersion/$torName" -OutFile $torTgz -UseBasicParsing
    $sha = (Get-FileHash -Algorithm SHA256 $torTgz).Hash.ToLower()
    if ($sha -ne $TorBundles[$torArch]) { throw "SHA-256 $sha is not the pinned $($TorBundles[$torArch])" }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $torExtract
    New-Item -ItemType Directory -Force -Path $torExtract, $torDir | Out-Null
    & tar.exe -xzf $torTgz -C $torExtract
    if ($LASTEXITCODE -ne 0) { throw 'tar could not extract the bundle' }
    Copy-Item -Path (Join-Path $torExtract 'tor\tor.exe') -Destination $torExe -Force
    Ok "tor $TorVersion installed ($torExe)"
  } catch {
    Warn "tor download failed ($($_.Exception.Message)); the chat's NEAR AI route needs it (or set PAWS_TOR_BIN to a tor.exe)"
  } finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $torExtract, $torTgz
  }
} else {
  Warn 'tor not installed; the chat''s NEAR AI route needs it (re-run pnpm bootstrap, or set PAWS_TOR_BIN to a tor.exe)'
}

# ------------------------------------------------------------------ zkAPI keys + Routstr client
# The default model route also needs zkAPI's proving keys (sha256-pinned) and the route's own client, built from the
# pinned routstr-confidential commit (cargo; a few minutes the first time). Both go to backend\native (gitignored).
Step 'NEAR AI route files (zkAPI keys + Routstr client; backend\native)'
if (Test-Path 'backend\native\zkapi\request.pk') { Ok 'zkAPI keys' }
elseif (Confirm-Step 'Fetch the zkAPI keys (from GitHub, sha256-checked)?') {
  & node backend\scripts\fetch-zkapi.mjs
  if ($LASTEXITCODE -eq 0) { Ok 'zkAPI keys fetched' } else { Warn 'failed; re-run: node backend\scripts\fetch-zkapi.mjs' }
} else { Warn 'skipped; the chat''s NEAR AI route needs them: node backend\scripts\fetch-zkapi.mjs' }
if (Test-Path 'backend\native\routstr\target\release\cu-2pc.exe') { Ok 'Routstr client' }
elseif (Confirm-Step 'Build the Routstr client now (cargo, a few minutes)?') {
  & pnpm --filter '@paws/core' build:routstr
  if ($LASTEXITCODE -eq 0) { Ok 'Routstr client built' } else { Warn 'failed; re-run: pnpm --filter @paws/core build:routstr' }
} else { Warn 'skipped; the chat''s NEAR AI route needs it: pnpm --filter @paws/core build:routstr' }

# ------------------------------------------------------------------ Local security models
# Prompt Guard, the tool-output guard and the alignment judge are tracked in git under models\ (their weights in Git
# LFS, pulled above). Missing, their checks fail open and say so.
Step 'Local security models (models\, from git)'
# the models paws.security.json names, so this never drifts from the config
$security = Get-Content 'backend\assets\config\paws.security.json' -Raw | ConvertFrom-Json
$missing = @($security.promptGuard.model, $security.toolGuard.model, $security.alignmentCheck.model) | Where-Object {
  $f = "models\$_\onnx\model.onnx"
  -not (Test-Path $f) -or ((Get-Content $f -TotalCount 1 -ErrorAction SilentlyContinue) -like 'version https://git-lfs*')
}
if (-not $missing) { Ok 'Prompt Guard, tool guard and alignment judge' }
else { Warn "missing: $($missing -join ', '); run: git sparse-checkout add models (if this is a sparse checkout), then git lfs pull --include=`"models/**`"" }

# ------------------------------------------------------------------ Voice models
# Whisper Base (141 MiB) and, for Spanish, the Opus-MT translator (431 MiB); each pull asks for a typed
# yes and keeps a file only if its SHA-256 matches, so -Yes never downloads them either.
if (-not $AppOnly) {
  Step 'Voice models (models\, never committed)'
  if (-not $Yes -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
    if (Confirm-Step 'Check for and download the voice models now? (Whisper Base 141 MiB; Spanish translator 431 MiB; each asks first)') {
      & pnpm harness models pull whisper
      if ($LASTEXITCODE -ne 0) { Warn 'not installed; re-run: pnpm harness models pull whisper' }
      & pnpm harness models pull translator
      if ($LASTEXITCODE -ne 0) { Warn 'not installed; re-run: pnpm harness models pull translator' }
    } else {
      Warn 'skipped; get them later with: pnpm harness models pull whisper (and translator, for Spanish)'
    }
  } else {
    Warn 'not an interactive run; get them later with: pnpm harness models pull whisper (and translator, for Spanish)'
  }
}

# ------------------------------------------------------------------ Document reader
# PDF invoices in chat: PDFium (this computer's build) and OCRia-nano-1, both pinned by SHA-256 in
# frontend\src-tauri\docreader\assets.json; the pull asks for a typed yes, so -Yes never downloads them.
# An app feature, so -AppOnly gets it too.
Step "Document reader (PDFium + OCRia-nano-1, ~49 MiB; models\, never committed)"
if (-not $Yes -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
  if (Confirm-Step "Check for and download the document reader's files now? (asks first)") {
    & pnpm harness models pull docreader
    if ($LASTEXITCODE -ne 0) { Warn 'not installed; re-run: pnpm harness models pull docreader' }
  } else {
    Warn "skipped; attaching invoices won't work until: pnpm harness models pull docreader"
  }
} else {
  Warn 'not an interactive run; get them later with: pnpm harness models pull docreader'
}
# The sandboxed helper itself (frontend\src-tauri\docreader), set up for pnpm dev as pnpm dev does it: the pinned
# files beside it, the only folder the launcher opens to its AppContainer. It only warns.
if (Get-Command cargo -ErrorAction SilentlyContinue) {
  Step 'Document reader helper (paws-docreader)'
  & node scripts/bundle-docreader.mjs --dev
  if ($LASTEXITCODE -eq 0) { Ok 'paws-docreader set up for pnpm dev' }
  else { Warn "attaching invoices won't work until: node scripts/bundle-docreader.mjs --dev" }
}

# ------------------------------------------------------------------ Final check
Step 'Checking the result'
if ($AppOnly) { node scripts/doctor.mjs --strict --app-only } else { node scripts/doctor.mjs --strict }
if ($LASTEXITCODE -eq 0) {
  Write-Host ''
  Write-Host 'PAWS is ready. Start the app with: pnpm dev' -ForegroundColor Green
  Write-Host 'Open a NEW terminal first if anything was installed, so PATH changes apply.' -ForegroundColor Green
}
exit $LASTEXITCODE