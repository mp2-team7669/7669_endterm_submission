import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function stageMacosTor(native, scratch) {
  const archive = "tor-0.4.9.18.tar.gz";
  const expected = "d40321e3b9fadd8783e2c9d1606586592f2c65184b1c6e81d1fbe3fd586cdc59";
  const tarball = join(scratch, archive);
  execFileSync("curl", ["-fsSL", "--retry", "2", "-o", tarball, "https://dist.torproject.org/" + archive]);
  if (createHash("sha256").update(readFileSync(tarball)).digest("hex") !== expected) {
    throw new Error(archive + " failed SHA-256 verification");
  }
  execFileSync("/usr/bin/tar", ["-xzf", tarball, "-C", scratch]);
  const cwd = join(scratch, "tor-0.4.9.18");
  const env = { ...process.env, LC_ALL: "C", LC_CTYPE: "C", LANG: "C" };
  const prefix = (name) => execFileSync("brew", ["--prefix", name], { encoding: "utf8" }).trim();
  const ssl = prefix("openssl@4");
  const event = prefix("libevent");
  execFileSync("./configure", [
    "--disable-asciidoc", "--disable-manpage", "--disable-unittests", "--disable-lzma", "--disable-zstd", "--disable-libscrypt",
    "--enable-static-openssl", "--with-openssl-dir=" + ssl, "--enable-static-libevent", "--with-libevent-dir=" + event,
  ], { cwd, env, stdio: "inherit" });
  execFileSync("make", ["-j", "6", "src/app/tor"], { cwd, env, stdio: "inherit" });

  const dir = join(native, "tor");
  mkdirSync(dir);
  const tor = join(dir, "tor");
  cpSync(join(cwd, "src", "app", "tor"), tor);
  cpSync(join(cwd, "LICENSE"), join(dir, "tor-LICENSE"));
  cpSync(join(ssl, "LICENSE.txt"), join(dir, "openssl-LICENSE"));
  cpSync(join(event, "LICENSE"), join(dir, "libevent-LICENSE"));
  const dependencies = execFileSync("otool", ["-L", tor], { encoding: "utf8" }).trim().split("\n").slice(1);
  if (dependencies.some((line) => !/^\s+(\/usr\/lib\/|\/System\/Library\/)/.test(line))) {
    throw new Error("The bundled Tor binary links to a non-system library");
  }
  execFileSync("codesign", ["--force", "--sign", process.env.APPLE_SIGNING_IDENTITY || "-", tor]);
  execFileSync(tor, ["--version"], { env: { PATH: "/usr/bin:/bin" } });
}

export function stageMacosNodeRoute(root, runtime, scratch) {
  const rawUrl = process.env.PAWS_ROUTSTR_URL?.trim();
  const pubkey = process.env.PAWS_ROUTSTR_PUBKEY?.trim().toLowerCase();
  if (!rawUrl && !pubkey) return;
  if (!rawUrl || !pubkey) throw new Error("Set both PAWS_ROUTSTR_URL and PAWS_ROUTSTR_PUBKEY");
  const url = URL.parse(rawUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PAWS_ROUTSTR_URL must be a bare HTTPS origin");
  }
  const pins = JSON.parse(readFileSync(join(runtime, "ZKRoutstr-API", "protocol", "pins.json"), "utf8"));
  if (!/^[0-9a-f]{64}$/.test(pubkey) || pubkey !== pins.sepolia.node_pubkey) {
    throw new Error("PAWS_ROUTSTR_PUBKEY must match the pinned Sepolia node key");
  }

  const native = join(runtime, "backend", "native");
  const sources = join(root, "backend", "native");
  const client = "routstr/routstr-confidential/crypto/client";
  const release = "routstr/target/release";
  mkdirSync(join(native, client), { recursive: true });
  mkdirSync(join(native, release), { recursive: true });
  mkdirSync(join(native, "zkapi"), { recursive: true });
  for (const file of [
    ...["package.json", "src", "vendor", "node_modules"].map((name) => join(client, name)),
    join(release, "cu-prover"), join(release, "cu-2pc"),
    ...["request.pk", "request.vk", "withdrawal.pk"].map((name) => join("zkapi", name)),
  ]) {
    cpSync(join(sources, file), join(native, file), { recursive: true, verbatimSymlinks: true });
  }

  stageMacosTor(native, scratch);
  writeFileSync(join(runtime, ".env.local"), `PAWS_ROUTSTR_URL=${url.origin}\nPAWS_ROUTSTR_PUBKEY=${pubkey}\n`);
}
