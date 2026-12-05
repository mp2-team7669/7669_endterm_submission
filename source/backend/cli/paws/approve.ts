/**
 * User approval. Required for every signature and every schedule; there is no flag, env var or
 * switch to skip it. It only accepts input from a real terminal, so piping "y" in does not work.
 */
import { createInterface } from "node:readline";

export class ApprovalDeclined extends Error {
  constructor(reason = "declined by user") {
    super(reason);
  }
}

/** Call before doing any work that leads to a signature, so a non-interactive run fails fast. */
export function assertInteractive(): void {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new ApprovalDeclined("This operation requires interactive confirmation. No changes were made.");
  }
}

export async function requireApproval(title: string, lines: [string, string][]): Promise<void> {
  assertInteractive();
  const width = Math.max(...lines.map(([k]) => k.length));
  const out = process.stderr;
  out.write(`\n=== ${title} ===\n`);
  for (const [k, v] of lines) out.write(`  ${k.padEnd(width)}  ${v}\n`);
  out.write("\n");

  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  const answer = await new Promise<string>((done) => rl.question("Approve? Type y to approve, anything else to cancel: ", done));
  rl.close();
  if (answer.trim().toLowerCase() !== "y") throw new ApprovalDeclined();
}
