/**
 * Terminal input for the harness CLI: one readline for the whole session, with a hidden mode for
 * PINs, recovery phrases and private keys. Secrets are only ever read from a real terminal: never an
 * argument, never piped (cli/paws/approve.ts assertInteractive), so a script can't approve a
 * signature or feed a key.
 *
 * What keeps a secret off the screen and out of memory that outlives its use:
 *   - hidden answers are not echoed, and are removed from readline's history (otherwise ↑ at the
 *     next prompt would print the PIN back in clear);
 *   - showSecret() shows a recovery phrase on the terminal's alternate screen, which has no
 *     scrollback, and clears it when you press Enter (or Ctrl-C, or the process exits);
 *   - only the main prompt's lines are kept for ↑ at all; dropFromHistory() removes one of those
 *     too (the session uses it when a command or message looked like a secret).
 */
import { createInterface, type Interface } from "node:readline";
import { assertInteractive } from "../paws/approve";

export { assertInteractive };

const ALT_ON = "\x1b[?1049h\x1b[2J\x1b[H";
const ALT_OFF = "\x1b[2J\x1b[3J\x1b[H\x1b[?1049l";

interface ReadlineInternals {
  _writeToOutput: (s: string) => void;
  history?: string[];
}

export interface TerminalStreams {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream & { isTTY?: boolean };
  /** Tests pass false; the real terminal requires a TTY for hidden input. */
  requireTty?: boolean;
}

export class Terminal {
  private readonly rl: Interface;
  private readonly out: NodeJS.WritableStream;
  private readonly requireTty: boolean;
  /**
   * While a hidden answer is typed: the question it was asked with. readline redraws a line as
   * "go to column 1, clear to the end of the screen, write prompt + typed text", so a question
   * written before readline's own prompt is wiped at once (the PIN prompt looked like a hang). The
   * question is readline's prompt instead, and only that prefix of each write reaches the screen.
   */
  private hiddenPrompt: string | null = null;
  private altScreen = false;
  private readonly restore = () => this.leaveAltScreen();

  constructor(streams: TerminalStreams = { input: process.stdin, output: process.stdout }) {
    this.out = streams.output;
    this.requireTty = streams.requireTty ?? true;
    this.rl = createInterface({ input: streams.input, output: streams.output, terminal: !!streams.input.isTTY, historySize: 50 });
    const rl = this.rl as unknown as ReadlineInternals;
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s: string) => {
      if (this.hiddenPrompt === null) write(s);
      else if (this.hiddenPrompt && s.startsWith(this.hiddenPrompt)) write(this.hiddenPrompt); // the question, never the typed text
    };
    // Ctrl-C: never leave a phrase on screen. readline turns it into SIGINT on the interface.
    this.rl.on("SIGINT", () => {
      this.leaveAltScreen();
      this.out.write("\n");
      this.rl.close();
    });
    process.once("exit", this.restore);
  }

  /**
   * A visible line. Resolves null at end of input (Ctrl-D / Ctrl-C). Only lines asked with
   * `{ history: true }` (the session's main prompt) stay in history for ↑; every other answer
   * (names, menu picks, confirmations) is dropped as soon as it is read.
   */
  ask(question: string, opts: { history?: boolean; prefill?: string } = {}): Promise<string | null> {
    return new Promise((done) => {
      const onClose = () => done(null);
      this.rl.once("close", onClose);
      this.rl.question(question, (answer) => {
        this.rl.off("close", onClose);
        if (!opts.history && answer) this.dropFromHistory(answer);
        done(answer);
      });
      if (opts.prefill) this.rl.write(opts.prefill); // editable, as if typed (e.g. a voice transcript to correct)
    });
  }

  /** A hidden line (PIN, phrase, key). Not echoed, and not kept in history. Needs a real terminal. */
  async askHidden(question: string): Promise<string | null> {
    if (this.requireTty) assertInteractive();
    this.hiddenPrompt = question;
    let answer: string | null = null;
    try {
      answer = await this.ask(question); // ask() already keeps it out of history; dropFromHistory below is belt and braces
      return answer;
    } finally {
      this.hiddenPrompt = null;
      if (answer) this.dropFromHistory(answer);
      this.out.write("\n");
    }
  }

  /** A yes/no question; only "y" or "yes" is yes. */
  async confirm(question: string): Promise<boolean> {
    const a = await this.ask(`${question} [y/N] `);
    return a !== null && /^\s*(y|yes)\s*$/i.test(a);
  }

  /** A yes/no that changes saved data: like `confirm`, but only from a real terminal (a piped "y" is refused). */
  async approve(question: string): Promise<boolean> {
    if (this.requireTty) assertInteractive();
    return this.confirm(question);
  }

  /** Removes every history entry equal to `line`. */
  dropFromHistory(line: string): void {
    const h = (this.rl as unknown as ReadlineInternals).history;
    if (!h) return;
    for (let i = h.length - 1; i >= 0; i--) if (h[i] === line || h[i] === line.trim()) h.splice(i, 1);
  }

  /** How many history entries there are (tests). */
  historyLength(): number {
    return (this.rl as unknown as ReadlineInternals).history?.length ?? 0;
  }

  /**
   * Shows `lines` on the alternate screen (no scrollback) until Enter, then wipes it and returns to
   * the normal screen. Nothing shown here stays in the terminal's history.
   */
  async showSecret(lines: string[], footer = "Press Enter when you have written it down. The screen will be cleared."): Promise<void> {
    if (this.requireTty) assertInteractive();
    this.altScreen = true;
    this.out.write(ALT_ON);
    try {
      this.out.write(lines.join("\n") + "\n\n");
      this.hiddenPrompt = footer; // the footer is the prompt (kept on screen); whatever is typed is not echoed and not kept
      const typed = await this.ask(footer);
      if (typed) this.dropFromHistory(typed);
    } finally {
      this.hiddenPrompt = null;
      this.leaveAltScreen();
    }
  }

  private leaveAltScreen(): void {
    if (!this.altScreen) return;
    this.altScreen = false;
    this.out.write(ALT_OFF);
  }

  close(): void {
    this.leaveAltScreen();
    process.off("exit", this.restore);
    this.rl.close();
  }
}
