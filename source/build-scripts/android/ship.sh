#!/usr/bin/env bash
# The signed Android release: build-scripts/android/README.md has each step and what it needs.
#   build-scripts/android/ship.sh   →   dist/android/paws-release-signed.apk
set -euo pipefail

: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK (README step 1).}"
: "${NDK_HOME:?Set NDK_HOME to the Android NDK (README step 1).}"
# The key (README step 2): PAWS_ANDROID_KEYSTORE and PAWS_ANDROID_KEY_ALIAS for a release key; unset, this machine's
# Android debug key, which signed the builds testers have now, so this build installs over them.
if [ -z "${PAWS_ANDROID_KEYSTORE:-}" ]; then
  PAWS_ANDROID_KEYSTORE="$HOME/.android/debug.keystore"
  PAWS_ANDROID_KEY_ALIAS=androiddebugkey
  export PAWS_ANDROID_KEYSTORE_PASS=android # Android's published debug password, not a secret
  echo "Signing with this machine's Android debug key (testing builds only; README step 2)." >&2
fi
: "${PAWS_ANDROID_KEY_ALIAS:?Set PAWS_ANDROID_KEY_ALIAS to the alias of the release key (README step 2).}"
[ -f "$PAWS_ANDROID_KEYSTORE" ] || { echo "No keystore at $PAWS_ANDROID_KEYSTORE (README step 2)." >&2; exit 1; }

# SQLCipher's vendored OpenSSL is compiled for the phone, and its build runs Perl (README step 1).
command -v perl >/dev/null || { echo "Install Perl: the phone's SQLCipher builds OpenSSL from source (README step 1)." >&2; exit 1; }

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
tools="$(ls -d "$ANDROID_HOME"/build-tools/*/ | sort -V | tail -1)"
[ -x "${tools}apksigner" ] || { echo "No apksigner in $tools: install Android SDK build-tools." >&2; exit 1; }

# 1. The Android project (once per checkout), then the release build. tauri.android.conf.json's beforeBuildCommand
#    packs Node, the phone bridge and the models first (scripts/prepare-android.mjs).
[ -d frontend/src-tauri/gen/android ] || pnpm --filter frontend tauri android init --ci --skip-targets-install
pnpm --filter frontend tauri android build --apk --target aarch64
unsigned=frontend/src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk

# 2. Align, sign, verify. The password: PAWS_ANDROID_KEYSTORE_PASS if set, else apksigner asks; never an argument.
out=dist/android
mkdir -p "$out"
"${tools}zipalign" -p -f 4 "$unsigned" "$out/aligned.apk"
pass=()
[ -n "${PAWS_ANDROID_KEYSTORE_PASS:-}" ] && pass=(--ks-pass env:PAWS_ANDROID_KEYSTORE_PASS)
"${tools}apksigner" sign --ks "$PAWS_ANDROID_KEYSTORE" --ks-key-alias "$PAWS_ANDROID_KEY_ALIAS" "${pass[@]}" \
  --out "$out/paws-release-signed.apk" "$out/aligned.apk"
rm -f "$out/aligned.apk" "$out/paws-release-signed.apk.idsig"
"${tools}apksigner" verify --print-certs "$out/paws-release-signed.apk"
sha256sum "$out/paws-release-signed.apk"
