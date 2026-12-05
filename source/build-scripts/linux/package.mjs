#!/usr/bin/env node
// Linux only, after a .deb build (build-scripts/linux/ship.sh runs it): what goes to a tester (goal 261201-linux-ship).
//
//   node build-scripts/linux/package.mjs          the zip (the .deb, "Install PAWS.sh", SHA256SUMS, README.txt and the
//                                                 test invoices) and the .tar.gz for Linux without apt
//   node build-scripts/linux/package.mjs --tar    only the .tar.gz
//
// The texts that go inside are in templates/ (__DEB__, __HASH__ and __VERSION__ are filled in here).
// Uses only Node built-ins.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeZip } from "../../scripts/lib/zip.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const tauriDir = join(root, "frontend", "src-tauri");
const bundleDir = join(tauriDir, "target", "release", "bundle");
const INVOICES = join(root, "backend", "tests", "documents", "fixtures", "corpus");
const PRODUCT = "PAWS";

const fail = (msg) => {
  console.error(`package: ${msg}`);
  process.exit(1);
};
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const template = (name) => readFileSync(join(here, "templates", name), "utf8");

/** The unpacked .deb folder Tauri leaves next to the .deb (its data/usr is the installed app). */
function unpackedDeb() {
  const debs = existsSync(join(bundleDir, "deb")) ? readdirSync(join(bundleDir, "deb")).filter((d) => !d.endsWith(".deb")) : [];
  if (debs.length !== 1) fail("expected one unpacked .deb folder in target/release/bundle/deb (build with --bundles deb)");
  return join(bundleDir, "deb", debs[0]);
}

/**
 * The zip a tester gets: `PAWS-<version>/` with the .deb, `Install PAWS.sh`, `SHA256SUMS`, `README.txt` and
 * `test-invoices/` (the document corpus, to try attaching). The installer checks the .deb against the hash written
 * into it at build time and refuses a damaged or changed copy, so a tester never handles a hash. It catches a broken or
 * incomplete download; it can't catch someone who replaces the whole zip (that needs signing): the zip's own SHA-256
 * is printed for sending separately.
 */
function zip(version, folder) {
  const debName = `${PRODUCT}_${version}_amd64.deb`;
  const deb = join(bundleDir, "deb", debName);
  if (!existsSync(deb)) fail(`${deb} not found (build with --bundles deb)`);
  const debBytes = readFileSync(deb);
  const hash = createHash("sha256").update(debBytes).digest("hex");
  const text = (name) => Buffer.from(template(name).replaceAll("__DEB__", debName).replaceAll("__HASH__", hash).replaceAll("__VERSION__", version));
  const invoices = readdirSync(INVOICES)
    .sort()
    .map((name) => ({ name: `${folder}/test-invoices/${name}`, data: readFileSync(join(INVOICES, name)), mode: 0o644 }));
  const zipPath = join(bundleDir, `${PRODUCT}_${version}_linux_x86_64.zip`);
  writeFileSync(
    zipPath,
    writeZip([
      { name: `${folder}/${debName}`, data: debBytes, store: true, mode: 0o644 },
      { name: `${folder}/Install PAWS.sh`, data: text("deb-install.sh"), mode: 0o755 },
      { name: `${folder}/SHA256SUMS`, data: Buffer.from(`${hash}  ${debName}\n`), mode: 0o644 },
      { name: `${folder}/README.txt`, data: text("deb-README.txt"), mode: 0o644 },
      ...invoices,
    ]),
  );
  const zipHash = sha256(zipPath);
  writeFileSync(`${zipPath}.sha256`, `${zipHash}  ${PRODUCT}_${version}_linux_x86_64.zip\n`);
  console.log(`package: ${zipPath} (${invoices.length} test invoices)\n  the .deb's SHA-256 (checked by "Install PAWS.sh"): ${hash}\n  the zip's SHA-256 (send it separately): ${zipHash}`);
}

/**
 * The same app as one .tar.gz, for Linux without apt (Arch, Fedora, …): `PAWS-<version>/` with `paws/` (the .deb's
 * usr/ tree: bin/, lib/PAWS/, share/), `install.sh`, `uninstall.sh`, `README.txt` and `test-invoices/`. It runs from
 * wherever it is unpacked (the app and the reader find their files in `../lib/PAWS` from their own path); install.sh
 * copies it to /opt/paws and adds the menu entry, the icons and `paws` on PATH.
 */
function tar(version, folder) {
  const stageDir = join(bundleDir, "tar-stage");
  const top = join(stageDir, folder);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(top, { recursive: true });
  execFileSync("cp", ["-a", join(unpackedDeb(), "data", "usr"), join(top, "paws")], { stdio: "inherit" });
  execFileSync("cp", ["-a", INVOICES, join(top, "test-invoices")], { stdio: "inherit" });
  const text = (name) => template(name).replaceAll("__VERSION__", version);
  writeFileSync(join(top, "install.sh"), text("tar-install.sh"), { mode: 0o755 });
  writeFileSync(join(top, "uninstall.sh"), text("tar-uninstall.sh"), { mode: 0o755 });
  writeFileSync(join(top, "README.txt"), text("tar-README.txt"), { mode: 0o644 });
  const tarPath = join(bundleDir, `${PRODUCT}_${version}_linux_x86_64.tar.gz`);
  execFileSync("tar", ["-czf", tarPath, "--owner=0", "--group=0", "-C", stageDir, folder], { stdio: "inherit" });
  rmSync(stageDir, { recursive: true, force: true });
  const tarHash = sha256(tarPath);
  writeFileSync(`${tarPath}.sha256`, `${tarHash}  ${PRODUCT}_${version}_linux_x86_64.tar.gz\n`);
  console.log(`package: ${tarPath}\n  its SHA-256 (send it separately): ${tarHash}`);
}

const { version } = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
const folder = `${PRODUCT}-${version}`;
const mode = process.argv[2];
if (mode === undefined) {
  zip(version, folder);
  tar(version, folder);
} else if (mode === "--tar") tar(version, folder);
else fail(`unknown option ${mode}`);
