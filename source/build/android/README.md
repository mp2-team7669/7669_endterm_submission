# Android: the signed release APK

One command builds the phone app and signs it. On Windows run `ship.ps1`, on Linux or macOS `ship.sh`.
The result is `dist/android/paws-release-signed.apk`.

## 1. Tools (once per machine)

- **Android SDK** with the **build-tools** package (`zipalign`, `apksigner`) and the **NDK**. Android Studio's
  SDK Manager installs all three.
- **JDK 17** for Gradle. Android Studio ships one.
- **Rust's Android target:** `rustup target add aarch64-linux-android`.
- **Perl and make.** The wallet's encrypted database (SQLCipher) comes with its own OpenSSL, which is compiled for
  the phone, and OpenSSL's build runs Perl and make.
  - Windows: install [Strawberry Perl](https://strawberryperl.com), which brings both, and put it on `PATH`. The
    Perl inside Git for Windows lacks modules OpenSSL needs.
  - Linux and macOS: the system Perl and make are enough.
- **The repo's packages:** `pnpm install` in `source/`.
- **Two environment variables:**
  - `ANDROID_HOME`: the SDK folder, e.g. `C:\Users\<you>\AppData\Local\Android\Sdk` or `~/Android/Sdk`.
  - `NDK_HOME`: the NDK inside it, e.g. `%ANDROID_HOME%\ndk\<version>`.

## 2. The signing key

**Testing builds (default).** Set nothing. The script signs with this machine's Android debug key
(`~/.android/debug.keystore`, alias `androiddebugkey`, Android's published password `android`), which Android
Studio or Gradle creates on first use. It says so when it signs.

The builds testers have now were made this way, with the debug key of the machine that built them. A new build
installs over them only if it is signed with that same key, so build from that machine. A build signed by another
machine's key needs the old app uninstalled first, which also deletes its wallet data on the phone.

**A real release.** Use a release key instead:

```
keytool -genkeypair -v -keystore paws-release.jks -alias paws -keyalg RSA -keysize 2048 -validity 10000
```

- Keep `paws-release.jks` **outside the repo** and back it up. Lose it and no later build can update the app.
- Set `PAWS_ANDROID_KEYSTORE` to its path and `PAWS_ANDROID_KEY_ALIAS` to `paws`.
- Leave `PAWS_ANDROID_KEYSTORE_PASS` unset and `apksigner` asks for the password. If you do set it, it is read
  from the environment, never written on a command line.

Switching from the debug key to a release key means every phone uninstalls the old app once.

## 3. Build and sign

```
build/android/ship.sh                                               # Linux, macOS
powershell -ExecutionPolicy Bypass -File build\android\ship.ps1    # Windows
```

What it does, in order:

1. **Creates the Android project** in `frontend/src-tauri/gen/android` if it isn't there
   (`tauri android init`). It is generated, not committed.
2. **Builds the release APK** (`tauri android build --apk --target aarch64`). Before compiling,
   `tauri.android.conf.json` runs `scripts/prepare-android.mjs`, which packs the embedded Node (nodejs-mobile,
   pinned by SHA-256), the phone bridge and the models.
3. **Aligns** the APK with `zipalign` and **signs** it with `apksigner`, using the newest build-tools installed.
4. **Verifies** the signature, then prints the signing certificate and the APK's SHA-256.

## 4. Install and check

```
adb install -r dist/android/paws-release-signed.apk
```

- **"INSTALL_FAILED_UPDATE_INCOMPATIBLE":** the phone's PAWS was signed with a different key. See step 2.
- **Comparing two builds:** the certificate's SHA-256 printed in step 3 is what the phone checks.
