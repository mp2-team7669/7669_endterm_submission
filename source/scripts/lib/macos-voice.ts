import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { TRANSLATOR, WHISPER_PAWS } from "../../backend/src/speech/config";

const whisperCommit = "197887742188b0ca0368e350b6815e57a80e1375";
const [destination, models, scratch] = process.argv.slice(2);
if (!destination || !models || !scratch) throw new Error("Usage: macos-voice.ts DESTINATION MODELS SCRATCH");

const source = join(scratch, "source");
const build = join(scratch, "build");
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: "inherit" });
if (!existsSync(join(source, ".git"))) {
  mkdirSync(source, { recursive: true });
  run("git", ["-C", source, "init", "-q"]);
  run("git", ["-C", source, "fetch", "--depth", "1", "https://github.com/ggml-org/whisper.cpp.git", whisperCommit]);
  run("git", ["-C", source, "checkout", "--detach", whisperCommit]);
}
if (execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== whisperCommit) {
  throw new Error("Whisper source does not match the pinned commit.");
}

run("cmake", [
  "-S", source, "-B", build, "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_OSX_DEPLOYMENT_TARGET=13.5",
  "-DBUILD_SHARED_LIBS=OFF", "-DGGML_NATIVE=OFF", "-DGGML_METAL=OFF", "-DGGML_OPENMP=OFF",
  "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_SERVER=OFF", "-DWHISPER_BUILD_EXAMPLES=ON",
]);
run("cmake", ["--build", build, "--target", "whisper-cli", "--parallel", "4"]);

const voiceFiles = [
  { path: `whisper/${WHISPER_PAWS.fileName}`, bytes: WHISPER_PAWS.bytes, sha256: WHISPER_PAWS.sha256 },
  ...TRANSLATOR.files.map(file => ({ ...file, path: `${TRANSLATOR.id}/${file.path}` })),
];
for (const file of voiceFiles) {
  const infile = join(models, file.path);
  if (!existsSync(infile) || statSync(infile).size !== file.bytes ||
      createHash("sha256").update(readFileSync(infile)).digest("hex") !== file.sha256) {
    throw new Error(`Voice asset ${file.path} missing or failed verification. Run pnpm harness models pull whisper and pnpm harness models pull translator.`);
  }
  const outfile = join(destination, file.path);
  mkdirSync(dirname(outfile), { recursive: true });
  copyFileSync(infile, outfile, constants.COPYFILE_FICLONE);
}

const executable = join(destination, "whisper", "bin", "whisper-cli");
mkdirSync(dirname(executable), { recursive: true });
copyFileSync(join(build, "bin", "whisper-cli"), executable);
copyFileSync(join(source, "LICENSE"), join(destination, "whisper", "LICENSE"));
run("codesign", ["--force", "--sign", process.env.APPLE_SIGNING_IDENTITY || "-", executable]);
