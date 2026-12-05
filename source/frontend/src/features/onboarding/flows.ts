/**
 * Onboarding paths and step numbering in one place. Screens navigate with `paths.*`, and
 * <StepHeader> reads "Step x of n" from `stepOf()`, so reordering a flow means editing only this file.
 */

const base = "/onboarding";

export const paths = {
  welcome: base,
  password: `${base}/password`,
  start: `${base}/start`,
  /** "Add a wallet" once a wallet exists: its own entry, with no way back into the first-run screens. */
  add: `${base}/add`,
  create: {
    name: `${base}/create/name`,
    warning: `${base}/create/warning`,
    phrase: `${base}/create/phrase`,
    verify: `${base}/create/verify`,
    pin: `${base}/create/pin`,
  },
  import: {
    name: `${base}/import/name`,
    method: `${base}/import/method`,
    phrase: `${base}/import/phrase`,
    key: `${base}/import/key`,
    pin: `${base}/import/pin`,
    settingUp: `${base}/import/setting-up`,
  },
  hardware: `${base}/hardware`,
  ready: `${base}/ready`,
  /** Returning user: pick a wallet, enter its PIN, pick an account. */
  unlock: `${base}/unlock`,
} as const;

/** Where "back" from a wallet's first step goes: the add-wallet screen, or first-run's start screen. */
export const startPath = (adding: boolean) => (adding ? paths.add : paths.start);

export type Flow = "start" | "create" | "import";

/** Header title and counted steps per flow. Screens on the same step number share a slot (e.g. import method + phrase). */
const flows: Record<Flow, { title: string; steps: string[][] }> = {
  start: { title: "Getting started", steps: [[paths.password], [paths.start]] },
  create: {
    title: "Create wallet",
    // The wallet is made at the PIN step (wallet.create needs the PIN), then its words are shown and checked.
    steps: [[paths.create.name], [paths.create.pin], [paths.create.warning], [paths.create.phrase], [paths.create.verify]],
  },
  import: {
    title: "Import wallet",
    steps: [[paths.import.name], [paths.import.method, paths.import.phrase, paths.import.key], [paths.import.pin, paths.import.settingUp]],
  },
};

export function stepOf(flow: Flow, path: string): { title: string; step: number; total: number } {
  const f = flows[flow];
  const index = f.steps.findIndex((slot) => slot.includes(path));
  return { title: f.title, step: index + 1, total: f.steps.length };
}
