# Build the Apple Silicon PAWS installer

This is the packaging path used for the macOS tester installer. To install an existing DMG, use the macOS install guide from the release.

## Build prerequisites

Use an Apple Silicon Mac on macOS 15 or later with Xcode Command Line Tools, Homebrew, and GitHub CLI access to the model release named by `MODEL_RELEASE` in `backend/cli/harness/models.ts` (not part of this repository). Start in `source/` with the Node version in `.nvmrc` and the pnpm version in `package.json`.

```sh
brew install cmake libevent openssl@4 uv
pnpm bootstrap
pnpm harness models pull docreader
pnpm harness models pull whisper
pnpm harness models pull translator
pnpm --filter @paws/core build:routstr
node backend/scripts/fetch-zkapi.mjs
```

Bootstrap installs the workspace dependencies. The model commands verify their pinned inputs. The installer downloads the pinned Node and Python runtimes and builds the pinned Tor and Whisper sources during packaging.

## Package and verify

Export `PAWS_ROUTSTR_URL` and `PAWS_ROUTSTR_PUBKEY` for the Sepolia deployment before running the packager. Obtain them from the PAWS node operator. The bundle includes these two public settings.

```sh
TMPDIR=/private/tmp LC_ALL=C LC_CTYPE=C LANG=C node scripts/bundle-docreader-macos.mjs
node scripts/bundle-docreader-macos.mjs --check
```

The DMG is written to `frontend/src-tauri/target/release/bundle/dmg/`. The check starts the bundled Node bridge, runs both guards, and tests the sandboxed PDF reader and the Privacy Pools prover.

The default signing mode is ad hoc for tester builds. A distribution build uses the team's `APPLE_SIGNING_IDENTITY` and requires Apple notarization before release. [Apple’s distribution requirements](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)

Publish the DMG, its SHA-256 checksum, and the install guide together as release assets.
