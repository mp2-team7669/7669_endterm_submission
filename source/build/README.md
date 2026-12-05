# Build scripts

One folder per operating system, with packaging or installation instructions for PAWS.

## Prebuilt packages

To try PAWS without building it, download the package for your OS:

| OS                    | Download                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| Windows               | [Windows PAWS](https://drive.google.com/file/d/1-5GfVHjLo3lRbPr8dx6k2Rq18oU3qlUz/view?usp=sharing) |
| macOS (Apple Silicon) | [macOS PAWS](https://drive.google.com/file/d/1iyqT7Wwwdj_wEOf-cRBeNSsCK2Y9m7D5/view?usp=sharing)   |
| Linux                 | [Linux PAWS](https://drive.google.com/file/d/1hlM7Rvn7910MWwCX1TJP3uPeJ7wWSdky/view?usp=sharing)   |
| Android               | [Android PAWS](https://drive.google.com/file/d/1GjpwHFkNQ1P5-7Ncc7zn6rnhEBvXVP8-/view?usp=sharing) |

The install steps for each OS are in its folder below.

## Building from source

| Folder               | Builds                                                                                 | Start with                             |
| -------------------- | -------------------------------------------------------------------------------------- | -------------------------------------- |
| [linux/](linux/)     | the .deb, a .tar.gz for Linux without apt, and a zip to send testers                   | [linux/README.md](linux/README.md)     |
| [windows/](windows/) | the NSIS setup .exe and the MSI                                                        | [windows/README.md](windows/README.md) |
| [android/](android/) | the signed release APK for phones (`ship.sh` on Linux or macOS, `ship.ps1` on Windows) | [android/README.md](android/README.md) |
| [macos/](macos/)     | installation guide for the Apple Silicon DMG                                           | [macos/README.md](macos/README.md)     |

`pnpm bundle` builds the standard macOS package (`scripts/bundle-docreader.mjs`).

The Windows package leaves out the zkAPI route, which the app hides there, so it needs no `build:routstr` and no
`PAWS_ROUTSTR_*` lines in `.env.local`.

Android's build needs the Android SDK and NDK, JDK 17, Rust's Android target, and Perl with make (the phone's
SQLCipher compiles OpenSSL); `android/README.md` lists them and how to get each.

The steps every OS shares (staging the PDF reader, the reminders daemon, the Node bridge and its Node; checking the
built bundle) live in `scripts/bundle-docreader.mjs`. What only one OS needs lives in its folder here.

`pnpm bundle` builds the locked-down release. A test build (Settings → Dev tools and the webview inspector kept, no PR
badge) needs `PAWS_SHIP=1`, which `linux/ship.sh` and `windows/ship.ps1` set.

