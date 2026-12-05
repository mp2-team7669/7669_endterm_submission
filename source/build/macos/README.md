# Install PAWS on an Apple Silicon Mac

Use an M-series Mac running **macOS 15 (Sequoia) or later**. You can check both under **Apple menu → About This Mac**. The installer includes the app and its runtime dependencies, so you can install it directly from Finder.

## 1. Get the installer

Get these files from the PAWS team or the project release.

- `PAWS_0.1.0_arm64_Final_ad99bd08.dmg` contains `PAWS.app` and its bundled runtimes, including Tor and Whisper.
- `PAWS_0.1.0_arm64_Final_ad99bd08.dmg.sha256` lets you verify the installer.
- `README.md` is this guide.

Keep the DMG and checksum together.

Open Terminal in the folder containing the files and verify the download.

```sh
LC_ALL=C shasum -a 256 -c PAWS_0.1.0_arm64_Final_ad99bd08.dmg.sha256
```

Continue when the filename is followed by `OK`. If it says `FAILED`, get a fresh copy from the team.

## 2. Install and open PAWS

1. Quit PAWS if it is already open.
2. Double-click the `.dmg` in Finder.
3. Drag **PAWS** onto the **Applications** shortcut in the disk image. If Finder asks to replace an older `PAWS.app`, replace it with this build.
4. Eject the disk image, then open **PAWS** from **Applications**.

## 3. Allow PAWS if macOS blocks the first launch

This tester build is ad hoc signed. If you got it from the PAWS team and verified its checksum, you can approve this copy of PAWS in macOS settings.

1. Try to open **PAWS** from **Applications**. If macOS blocks it, dismiss the warning.
2. Open **System Settings → Privacy & Security** and scroll down to **Security**.
3. Click **Open Anyway** for PAWS, then confirm **Open** when prompted. If the button has disappeared, try opening PAWS again and return to Settings.

This creates an exception for PAWS only. If your Mac is managed and the exception is unavailable, ask your administrator or request a notarized installer from the PAWS team. [Apple’s first-open instructions](https://support.apple.com/en-us/102445)

## 4. Enable the chat microphone

Click the microphone in PAWS chat and choose **Allow** when macOS asks. If you previously denied access, turn on **PAWS** in **System Settings → Privacy & Security → Microphone**, then quit and reopen PAWS. [Apple’s Privacy & Security settings guide](https://support.apple.com/en-om/guide/mac-help/mchl211c911f/mac)

## Optional AI fallback

The installer includes the configuration for the default PAWS Routstr route, which uses a zkAPI note. If that route is unavailable and you have your own provider key, you can enter it in **PAWS → Settings → AI fallback** under **NEAR AI API key** or **OpenRouter API key**. PAWS asks before using a fallback.
