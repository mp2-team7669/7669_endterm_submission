// @pipeline reminders
/**
 * `pnpm harness remind …`: personal reminders from the terminal. CLI-only; the app is unchanged.
 *
 *   remind "<natural language>" | remind --voice   [--tz Area/City] [--policy all_missed|latest_only|notify_once|skip|ask_user]
 *   remind list [--upcoming|--missed|--failed] | show <id> | edit <id> "<natural language>" | edit <id> --title "<text>"
 *   remind cancel|pause|resume|delete <id> | snooze <id> --minutes N | failed | retry <occurrence-id> | recover
 *   remind service install|uninstall|start|stop|restart|status|logs
 *   remind notifications status|test|permissions | doctor | init [--allow-unencrypted] | reset --yes
 *   every command: [--profile <name>] [--json]
 *
 * Flow for a new reminder, all on this computer: secret scrub (refuses keys/phrases) → local DeBERTa Prompt
 * Guard (block on flag, fail open and say so) → the intent classifier (a payment, swap or permission is
 * refused: reminders never move money) → deterministic parser (one question if anything is
 * missing) → the `paws-reminders` binary validates again and stores it encrypted. No model, no network,
 * no wallet: reminders never create, sign or approve a transaction. The NEAR model fallback is disabled
 * by default and not part of this flow (docs/reminders/README.md).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseReminder, type ParsedReminder } from "../../src/reminders/parse";
import { classifyIntent, scrubSecrets } from "../../src/pipeline/intent";
import { runPromptGuard } from "../../src/security/promptGuard";
import { voiceConfig } from "../../src/speech/config";
import { loadConfig, MODELS_DIR, modelLoaders, REPO_ROOT } from "../paws/context";
import { EXIT, UsageError, type Args } from "./args";
import { printTable } from "./render";
import { Terminal } from "./terminal";
import { captureVoice } from "./voice";

const CRATE = join(REPO_ROOT, "frontend", "src-tauri", "reminders");
export const BUILD_COMMAND = `cargo build --release --manifest-path ${join("frontend", "src-tauri", "reminders", "Cargo.toml")}`;
const EXE = process.platform === "win32" ? "paws-reminders.exe" : "paws-reminders";
const SUBCOMMANDS = new Set(["list", "show", "edit", "cancel", "pause", "resume", "delete", "snooze", "failed", "retry", "recover", "service", "notifications", "doctor", "init", "reset", "help"]);
const POLICIES = new Set(["all_missed", "latest_only", "notify_once", "skip", "ask_user"]);

export function remindersBin(env = process.env): string | null {
  if (env.PAWS_REMINDERS_BIN) return env.PAWS_REMINDERS_BIN;
  return [join(CRATE, "target", "release", EXE), join(CRATE, "target", "debug", EXE)].find((p) => existsSync(p)) ?? null;
}

/** Every line the binary writes (validated: the binary's output is a process boundary). */
const Reply = z.object({ ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() });
export type Reply = z.infer<typeof Reply>;
const ReminderZ = z.object({ id: z.string(), title: z.string(), status: z.string(), rrule: z.string().nullable(), startLocal: z.string(), timezone: z.string(), nextDueMs: z.number().nullable(), missedPolicy: z.string() });
const OccurrenceZ = z.object({ id: z.string(), reminderId: z.string(), scheduledMs: z.number(), status: z.string(), note: z.string().nullable(), lastError: z.string().nullable(), title: z.string().optional() });
const ShowZ = z.object({ reminder: ReminderZ, occurrences: z.array(OccurrenceZ) });
const RecordZ = z.record(z.string(), z.unknown());
type Reminder = z.infer<typeof ReminderZ>;
type Occurrence = z.infer<typeof OccurrenceZ>;

/** Runs the binary once; argv items are passed as an array (no shell). */
export type Runner = (argv: string[], input?: string) => Reply[];

export function binaryRunner(bin: string, timeoutMs = 60_000): Runner {
  return (argv, input) => {
    const r = spawnSync(bin, argv, { input, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
    if (r.error) return [{ ok: false, error: `cannot run paws-reminders: ${r.error.message}` }];
    const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim());
    const replies = lines.flatMap((l): Reply[] => {
      try {
        const v = Reply.safeParse(JSON.parse(l));
        return v.success ? [v.data] : [];
      } catch {
        return [];
      }
    });
    return replies.length ? replies : [{ ok: false, error: (r.stderr || "paws-reminders gave no reply").trim().slice(0, 500) }];
  };
}

export interface RemindDeps {
  run: Runner;
  timezone: string;
  nowMs: () => number;
  /** Local Prompt Guard; returns blocked / failedOpen. Tests pass a fake. */
  guard: (text: string) => Promise<{ blocked: boolean; failedOpen: boolean; score: number | null }>;
  /** The local intent classifier: each task's intent and mode. */
  classify: (text: string) => Promise<{ intent: string; mode: string }[]>;
  out: (s: string) => void;
  err: (s: string) => void;
  /** `--voice`: the existing /voice capture (local Whisper Base, review, Use / Edit / Record again); the confirmed English or null. */
  voice: () => Promise<string | null>;
}

function defaultDeps(): RemindDeps {
  const bin = remindersBin();
  if (!bin) throw new UsageError(`the reminders helper isn't built. Build it once with:\n  ${BUILD_COMMAND}`);
  const { config } = loadConfig({});
  const models = modelLoaders(config);
  return {
    run: binaryRunner(bin),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    nowMs: () => Date.now(),
    guard: async (text) => {
      const r = await runPromptGuard(models.guard, text, "prompt_guard_input", config.switches.prompt_guard_input, config.promptGuard);
      return { blocked: r.blocked, failedOpen: r.failedOpen, score: r.score };
    },
    classify: async (text) => (await classifyIntent(text)).tasks.map((t) => ({ intent: t.intent, mode: t.mode })),
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    voice: async () => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new UsageError("--voice needs an interactive terminal (Enter stops the recording)");
      const term = new Terminal();
      try {
        return (await captureVoice(term, voiceConfig(MODELS_DIR), {}, { send: "Use" }))?.send ?? null;
      } finally {
        term.close();
      }
    },
  };
}

export async function remind(args: Args, deps: RemindDeps = defaultDeps()): Promise<number> {
  const profile = args.v.get("--profile") ?? "default";
  if (!/^[a-z0-9_-]{1,32}$/.test(profile)) throw new UsageError("--profile must be 1-32 characters of a-z, 0-9, - or _");
  const json = args.b.has("--json");
  const tz = args.v.get("--tz") ?? deps.timezone;
  const sub = args.pos[0];
  const base = ["--profile", profile];
  const emit = (value: unknown, human: () => void) => (json ? deps.out(JSON.stringify(value, null, 1)) : human());
  const fail = (msg: string, code: number = EXIT.error) => {
    if (json) deps.out(JSON.stringify({ ok: false, error: msg }));
    else deps.err(msg);
    return code;
  };
  const exec = (op: Record<string, unknown>): Reply => deps.run([...base, "exec"], JSON.stringify({ id: 1, ...op }) + "\n")[0] ?? { ok: false, error: "no reply" };
  const id = (i = 1) => {
    const v = args.pos[i];
    if (!v) throw new UsageError(`${sub} needs an id (see \`pnpm harness remind list\`)`);
    return v;
  };
  const simple = (reply: Reply, human: (r: unknown) => void) => {
    if (!reply.ok) return fail(reply.error ?? "failed");
    emit(reply.result, () => human(reply.result));
    return EXIT.ok;
  };

  if ((!sub && !args.b.has("--voice")) || sub === "help") {
    deps.out(HELP);
    return EXIT.ok;
  }

  if (sub === undefined || !SUBCOMMANDS.has(sub)) {
    // A natural-language reminder (or --voice): everything positional is the text.
    const policy = args.v.get("--policy");
    if (policy && !POLICIES.has(policy)) throw new UsageError(`--policy must be one of ${[...POLICIES].join(", ")}`);
    let text = args.pos.join(" ");
    if (args.b.has("--voice")) {
      if (text) throw new UsageError("give the reminder either as text or with --voice, not both");
      const spoken = await deps.voice();
      if (!spoken) return EXIT.declined;
      text = spoken; // the same checks as typed text from here on
    }
    const prepared = await prepare(text, tz, deps);
    if (!prepared.ok) return fail(prepared.message, prepared.code);
    const r = prepared.reminder;
    return simple(exec({ op: "create", title: r.title, timezone: r.timezone, startLocal: r.startLocal, rrule: r.rrule, ...(policy ? { missedPolicy: policy } : {}) }), (v) => {
      const rem = ReminderZ.parse(v);
      deps.out(`Reminder saved: "${rem.title}"\n  ${r.describe}\n  next: ${when(rem.nextDueMs, rem.timezone)}\n  id: ${rem.id}`);
      deps.out("  (delivered by the reminder service: `pnpm harness remind service status`)");
    });
  }

  switch (sub) {
    case "list": {
      const filter = args.b.has("--upcoming") ? "upcoming" : args.b.has("--missed") ? "missed" : args.b.has("--failed") ? "failed" : "all";
      return simple(exec({ op: "list", filter }), (v) => listHuman(v, filter, deps));
    }
    case "failed":
      return simple(exec({ op: "list", filter: "failed" }), (v) => listHuman(v, "failed", deps));
    case "show":
      return simple(exec({ op: "show", id: id() }), (v) => {
        const { reminder: r, occurrences } = ShowZ.parse(v);
        printTable(`REMINDER ${r.id}`, [
          ["Text", r.title], ["Status", r.status], ["Repeats", r.rrule ?? "no"], ["Start (local)", `${r.startLocal} ${r.timezone}`],
          ["Next", when(r.nextDueMs, r.timezone)], ["Missed policy", r.missedPolicy],
        ]);
        for (const o of occurrences.slice(0, 10)) deps.out(`  ${when(o.scheduledMs, r.timezone)}  ${o.status}${o.note ? ` (${o.note})` : ""}${o.lastError ? `: ${o.lastError}` : ""}  [${o.id}]`);
      });
    case "edit": {
      const target = id();
      const title = args.v.get("--title");
      const text = args.pos.slice(2).join(" ");
      let patch: Record<string, unknown>;
      if (title !== undefined) {
        const s = scrubSecrets(title);
        if (s.found.length) return fail("that text looks like it contains a secret (key or recovery phrase); it was not saved", EXIT.blocked);
        patch = { title };
      } else if (text) {
        const prepared = await prepare(text, tz, deps);
        if (!prepared.ok) return fail(prepared.message, prepared.code);
        const r = prepared.reminder;
        patch = { title: r.title, timezone: r.timezone, startLocal: r.startLocal, rrule: r.rrule };
      } else throw new UsageError('edit <id> "<new reminder text with time>" or edit <id> --title "<text>"');
      return simple(exec({ op: "update", id: target, patch }), (v) => {
        const rem = ReminderZ.parse(v);
        deps.out(`Updated: "${rem.title}", next ${when(rem.nextDueMs, rem.timezone)}`);
      });
    }
    case "cancel":
    case "pause":
    case "resume":
    case "delete":
      return simple(exec({ op: sub, id: id() }), () => deps.out(`${sub[0]!.toUpperCase()}${sub.slice(1)}${sub.endsWith("e") ? "d" : "ed"}: ${args.pos[1]}`));
    case "snooze": {
      const minutes = Number(args.v.get("--minutes") ?? "10");
      if (!Number.isInteger(minutes) || minutes < 1) throw new UsageError("--minutes must be a whole number of minutes (default 10)");
      return simple(exec({ op: "snooze", id: id(), minutes }), (v) => deps.out(`Snoozed until ${when(OccurrenceZ.parse(v).scheduledMs, tz)}`));
    }
    case "retry":
      return simple(exec({ op: "retry", occurrenceId: id() }), () => deps.out(`Queued again: ${args.pos[1]}`));
    case "recover":
      return simple(exec({ op: "recover" }), (v) => deps.out(JSON.stringify(v)));
    case "service": {
      const action = args.pos[1];
      if (!action || !["install", "uninstall", "start", "stop", "restart", "status", "logs"].includes(action)) throw new UsageError("remind service install|uninstall|start|stop|restart|status|logs");
      const reply = deps.run([...base, "service", action])[0] ?? { ok: false, error: "no reply" };
      return simple(reply, (v) => {
        const r = RecordZ.parse(v);
        if (action === "logs") deps.out(`${String(r.file)}\n${String(r.tail ?? "") || "(empty)"}${r.journal ? `\n--- journal ---\n${String(r.journal)}` : ""}`);
        else printTable(`REMINDER SERVICE (${action})`, Object.entries(r).map(([k, val]) => [k, String(val)]));
        if (action === "install") deps.out("Note: the service runs this build's binary from the repo. If you move or rebuild in another place, run `remind service install` again.");
      });
    }
    case "notifications": {
      const action = args.pos[1] ?? "status";
      if (!["status", "test", "permissions"].includes(action)) throw new UsageError("remind notifications status|test|permissions");
      const reply = deps.run([...base, "notify", action === "test" ? "test" : "status"])[0] ?? { ok: false, error: "no reply" };
      return simple(reply, (v) => {
        printTable(`NOTIFICATIONS (${action})`, Object.entries(RecordZ.parse(v)).map(([k, val]) => [k, String(val)]));
        if (action === "permissions") deps.out(process.platform === "darwin" ? PERMISSIONS.darwin : process.platform === "win32" ? PERMISSIONS.win32 : PERMISSIONS.linux);
      });
    }
    case "doctor": {
      const reply = deps.run([...base, "doctor"])[0] ?? { ok: false, error: "no reply" };
      if (!reply.ok) return fail(reply.error ?? "failed");
      const report = { ...RecordZ.parse(reply.result), cliTimezone: tz };
      emit(report, () => printTable("REMINDERS DOCTOR", Object.entries(report).map(([k, val]) => [k, typeof val === "object" ? JSON.stringify(val) : String(val)])));
      return EXIT.ok;
    }
    case "init":
      return simple(deps.run([...base, "init", ...(args.b.has("--allow-unencrypted") ? ["--allow-unencrypted"] : [])])[0] ?? { ok: false, error: "no reply" }, (v) => deps.out(JSON.stringify(v)));
    case "reset":
      if (!args.b.has("--yes")) throw new UsageError("reset deletes every reminder of this profile and its key: add --yes to confirm");
      return simple(deps.run([...base, "reset", "--yes"])[0] ?? { ok: false, error: "no reply" }, () => deps.out(`Reminders for profile '${profile}' deleted.`));
  }
  throw new UsageError(`unknown remind command '${sub}'`);
}

type Prepared = { ok: true; reminder: ParsedReminder } | { ok: false; message: string; code: number };

/** Secret scrub → local Prompt Guard → deterministic parse. */
async function prepare(text: string, tz: string, deps: RemindDeps): Promise<Prepared> {
  if (!text.trim()) return { ok: false, message: 'What should I remind you about? e.g. pnpm harness remind "in 10 minutes to drink water"', code: EXIT.error };
  if (scrubSecrets(text).found.length) return { ok: false, message: "that text looks like it contains a secret (private key or recovery phrase); reminders never store secrets, so it was not saved", code: EXIT.blocked };
  const g = await deps.guard(text);
  if (g.blocked) return { ok: false, message: `PAWS's Prompt Guard flagged this text (score ${g.score?.toFixed(4) ?? "?"}); it was not saved. Rephrase it as a plain reminder.`, code: EXIT.blocked };
  if (g.failedOpen) deps.err("note: Prompt Guard model not available; the text was not scored (pnpm harness models pull guard)");
  // Any other write intent (send, swap, payment schedule, approval…) is a wallet action, not a reminder.
  const action = (await deps.classify(text)).find((t) => t.mode === "write" && t.intent !== "set_reminder");
  if (action) return { ok: false, message: `that reads as a wallet action (${action.intent}), not a reminder; reminders never move money or change permissions. Use the wallet (pnpm harness chat) or scheduled payments (pnpm harness schedule), or phrase it as "remind me to …".`, code: EXIT.blocked };
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    return { ok: false, message: `'${tz}' is not a time zone (use an IANA name like Asia/Kolkata)`, code: EXIT.error };
  }
  const parsed = parseReminder(text, { timezone: tz, nowMs: deps.nowMs() });
  if (!parsed.ok) return { ok: false, message: parsed.question, code: EXIT.declined };
  return { ok: true, reminder: parsed.reminder };
}


export function when(ms: number | null | undefined, tz: string): string {
  if (ms === null || ms === undefined) return "—";
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(new Date(ms)) + ` (${tz})`;
  } catch {
    return new Date(ms).toISOString();
  }
}

function listHuman(value: unknown, filter: string, deps: RemindDeps): void {
  const rows = z.array(z.unknown()).parse(value);
  if (!rows.length) {
    deps.out(filter === "all" ? "No reminders yet. Try: pnpm harness remind \"in 10 minutes to drink water\"" : `No ${filter} reminders.`);
    return;
  }
  if (filter === "missed" || filter === "failed") {
    for (const o of z.array(OccurrenceZ).parse(rows)) deps.out(`  ${new Date(o.scheduledMs).toISOString()}  ${o.status}  "${o.title ?? ""}"${o.lastError ? `: ${o.lastError}` : ""}  [${o.id}]`);
    return;
  }
  for (const r of z.array(ReminderZ).parse(rows)) deps.out(`  ${r.id.slice(0, 8)}  ${r.status.padEnd(9)} ${when(r.nextDueMs, r.timezone).padEnd(36)} ${r.rrule ? "repeats" : "once   "}  ${r.title}`);
  deps.out("  (full ids: --json, or `remind show <id>` accepts the full id)");
}

const PERMISSIONS = {
  darwin: "macOS: notifications from the reminder service appear under the app macOS attributes them to (often Script Editor or Terminal). If nothing appears: System Settings > Notifications > that app > Allow notifications. Proper PAWS-branded notifications need a signed PAWS app bundle (not available yet).",
  win32: "Windows: toasts are sent under Windows PowerShell's app id until PAWS has an installer. If nothing appears: Settings > System > Notifications (allow Windows PowerShell; check Focus assist / Do not disturb).",
  linux: "Linux: notifications use the freedesktop service on the session D-Bus (GNOME, KDE, dunst, mako, …). If `status` says unavailable, start a notification daemon for your desktop; missed deliveries are retried and listed by `remind failed`.",
};

const HELP = `PAWS personal reminders (CLI only; never touches the wallet)

  pnpm harness remind "Remind me in 10 minutes to drink water"
  pnpm harness remind "Remind me every Monday at 9 AM to attend the meeting" [--tz Asia/Kolkata] [--policy notify_once]
  pnpm harness remind --voice        (speak it: local Whisper Base, English or Spanish; you review it first)
  pnpm harness remind list [--upcoming|--missed|--failed] [--json]
  pnpm harness remind show|cancel|pause|resume|delete <id>
  pnpm harness remind edit <id> "<new text with time>"   |   edit <id> --title "<new text>"
  pnpm harness remind snooze <id> --minutes 10
  pnpm harness remind failed | retry <occurrence-id> | recover | doctor
  pnpm harness remind service install|uninstall|start|stop|restart|status|logs
  pnpm harness remind notifications status|test|permissions
  pnpm harness remind init [--allow-unencrypted] | reset --yes
  Options: --profile <name> (default "default"), --json
  Exit codes: 0 ok, 1 error, 2 refused (secret or Prompt Guard), 3 needs a detail (the question is printed)
  Missed-reminder policies: all_missed, latest_only, notify_once (default), skip, ask_user
  Build the helper once: ${BUILD_COMMAND}`;
