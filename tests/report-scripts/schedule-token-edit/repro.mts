// Reproduction (E8): editing a scheduled payment's token keeps the number (250 USDC -> 250 ETH).
//
// At 0f0de0c the Scheduled payments screen (frontend/src/features/schedules/components/SchedulesPanel.tsx:106-138,
// UpcomingRow) has Edit, which unlocks a token picker and an amount field. Changing the token only calls
// setToken(); the amount field keeps "250.00", the check (amountError) only counts decimal places, and Save
// writes { token: "ETH", amount: "250.00" } with useSchedulesStore.update(). "250.00 USDC every month" becomes
// "250.00 ETH every month", about 1,000x the value, with no warning and no re-approval.
// Note: at 0f0de0c this screen still listed demo schedules (features/schedules/mockData.ts) kept in memory: the
// edit changed what the app shows, and nothing reached the backend (it had no edit command either).
// Fixed by removal in 2a03487d (2026-11-25): Edit is gone ("a schedule's limits were approved with the PIN, so a
// change is a new schedule"); the list comes from the encrypted database and only pause / resume / cancel remain.
//
// How it works: it imports the checkout's own code and renders the checkout's SchedulesPanel with the checkout's
// react-dom into a small in-memory DOM written here (no jsdom in the checkout). Controls are used by calling the
// React props handlers on the rendered nodes (what a click / change / submit ends in).
//   If the checkout's schedules store has update() (0f0de0c): the panel is wired as pages/SchedulesPage.tsx does,
//   Edit on "Car EMI", the token picker set to ETH, the form submitted; then it reads the store and the home card
//   line (describePayment).
//   Otherwise (newer): it looks for ANY way to change a schedule's token or amount and keep it: the rendered
//   panel's controls (an Edit button, a token picker, an amount field), the store's actions, the exports of
//   features/schedules/api.ts, the Tauri commands registered in src-tauri/src/bindings.rs, the paws-storage
//   (terminal) and Node bridge schedule methods, and every SQL UPDATE in src-tauri/src/storage/schedules.rs
//   (does any SET a payment column: amount, recipient, limits, chain, token?). Rust is read as source, not run.
// Vite build-time values are recreated in memory (CSS/asset imports as empty modules, import.meta.env as
// vite.config.ts defines it). No checkout file changes. Offline.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's frontend/; ../_both.mts)
// Usage (from the PAWS checkout's frontend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (the token changed and the number stayed), 0 = not reproduced (no edit path, or the amount
//       is not carried over), 2 = could not run (or an edit path exists that this script does not drive).
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "frontend");

const argv = process.argv.slice(2);
const ai = argv.indexOf("--paws");
const PAWS = resolve(ai >= 0 && argv[ai + 1] ? argv[ai + 1]! : resolve(process.cwd(), ".."));
const F = PAWS + "/frontend/src/";
const T = PAWS + "/frontend/src-tauri/src/";
const out = (s: string) => void process.stdout.write(s + "\n");
const fail = (s: string): never => {
  out(s);
  process.exit(2);
};
if (!existsSync(F + "features/schedules/components/SchedulesPanel.tsx") || !existsSync(F + "store/schedulesStore.ts"))
  fail(`not a PAWS checkout with the schedules feature (SchedulesPanel.tsx, store/schedulesStore.ts): ${PAWS} (pass --paws <dir>)`);

registerHooks({
  load(url, ctx, next) {
    if (/\.(css|svg|png|jpe?g|gif|webp|woff2?|mp3|wav|riv)(\?.*)?$/.test(url))
      return { format: "module", source: "export default new Proxy({}, { get: (_, k) => (typeof k === 'string' ? k : undefined) });", shortCircuit: true };
    const r = next(url, ctx);
    if (url.startsWith("file://" + F) && r.source && String(r.source).includes("import.meta.env"))
      return { ...r, source: 'import.meta.env = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: "/", VITE_PAWS_PHONE: "" };\n' + String(r.source) };
    return r;
  },
});

// ---- a small in-memory DOM: enough for react-dom to create, update and remove elements
const HTML_NS = "http://www.w3.org/1999/xhtml";
class FNode {
  childNodes: FNode[] = [];
  parentNode: FNode | null = null;
  nodeValue: string | null = null;
  attrs = new Map<string, string>();
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void; removeProperty?: (k: string) => void } = {
    setProperty(k: string, v: string) { (this as any)[k] = v; },
    removeProperty(k: string) { delete (this as any)[k]; },
  } as any;
  _value: string | undefined;
  selected = false;
  defaultSelected = false;
  checked = false;
  constructor(readonly nodeType: number, readonly nodeName: string, public ownerDocument: any, readonly namespaceURI: string = HTML_NS) {}
  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null; }
  get previousSibling() { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) - 1] ?? null : null; }
  appendChild(c: FNode) { c.parentNode?.removeChild(c); this.childNodes.push(c); c.parentNode = this; return c; }
  insertBefore(c: FNode, ref: FNode | null) {
    if (!ref) return this.appendChild(c);
    c.parentNode?.removeChild(c);
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, c);
    c.parentNode = this;
    return c;
  }
  removeChild(c: FNode) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
  contains(n: FNode | null): boolean { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent(): string { return this.nodeType === 3 ? (this.nodeValue ?? "") : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) {
    if (this.nodeType === 3) { this.nodeValue = v; return; }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(this.ownerDocument.createTextNode(v));
  }
  get data() { return this.nodeValue ?? ""; }
  set data(v: string) { this.nodeValue = v; }
  setAttribute(n: string, v: unknown) { this.attrs.set(n, String(v)); }
  setAttributeNS(_ns: string, n: string, v: unknown) { this.attrs.set(n, String(v)); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  hasAttribute(n: string) { return this.attrs.has(n); }
  removeAttribute(n: string) { this.attrs.delete(n); }
  removeAttributeNS(_ns: string, n: string) { this.attrs.delete(n); }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  blur() {}
  get options(): FNode[] { const r: FNode[] = []; const walk = (n: FNode) => n.childNodes.forEach((c) => (c.nodeName === "OPTION" ? r.push(c) : walk(c))); walk(this); return r; }
  get value(): string {
    if (this.nodeName === "SELECT") return this.options.find((o) => o.selected)?.value ?? this.options[0]?.value ?? "";
    if (this.nodeName === "OPTION") return this._value ?? this.attrs.get("value") ?? this.textContent;
    return this._value ?? "";
  }
  set value(v: string) {
    if (this.nodeName === "SELECT") for (const o of this.options) o.selected = o.value === String(v);
    else this._value = String(v);
  }
  get defaultValue() { return this.attrs.get("value") ?? ""; }
  set defaultValue(v: string) { this.attrs.set("value", String(v)); }
}
const doc: any = new FNode(9, "#document", null);
doc.ownerDocument = null;
doc.createElement = (t: string) => new FNode(1, t.toUpperCase(), doc);
doc.createElementNS = (ns: string, t: string) => new FNode(1, t, doc, ns);
doc.createTextNode = (s: string) => Object.assign(new FNode(3, "#text", doc), { nodeValue: s });
doc.createComment = (s: string) => Object.assign(new FNode(8, "#comment", doc), { nodeValue: s });
doc.activeElement = null;
doc.body = null;
const win: any = new EventTarget();
Object.assign(win, { document: doc, HTMLIFrameElement: class {}, location: { hash: "#/" }, __TAURI_INTERNALS__: { invoke: async () => null } });
doc.defaultView = win;
(globalThis as any).window = win;
(globalThis as any).document = doc;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const all = (n: FNode, pred: (x: FNode) => boolean, acc: FNode[] = []): FNode[] => {
  if (pred(n)) acc.push(n);
  n.childNodes.forEach((c) => all(c, pred, acc));
  return acc;
};
const props = (n: FNode): Record<string, any> => (n as any)[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const label = (n: FNode) => n.getAttribute("aria-label") ?? n.textContent.trim();

const req = createRequire(F + "main.tsx");
const React = (await import(pathToFileURL(req.resolve("react")).href)).default;
const { createRoot } = await import(pathToFileURL(req.resolve("react-dom/client")).href);
const act = React.act as (fn: () => unknown) => Promise<void>;

const storeMod = await import(F + "store/schedulesStore.ts");
const useSchedulesStore = storeMod.useSchedulesStore;
const panelMod = await import(F + "features/schedules/components/SchedulesPanel.tsx");
const SchedulesPanel = panelMod.SchedulesPanel;
if (!useSchedulesStore || !SchedulesPanel) fail("schedules store or SchedulesPanel not exported as expected");
const state = useSchedulesStore.getState();
const actions = Object.keys(state).filter((k) => typeof state[k] === "function");

out(`PAWS checkout: ${PAWS}`);
out(`schedules store actions: ${actions.join(", ")}\n`);

const container = new FNode(1, "DIV", doc);
const root = createRoot(container);
let vulnerable = false;

if (actions.includes("update")) {
  // ================================================================ 0f0de0c: Edit exists
  const { describePayment } = await import(F + "features/schedules/mockData.ts");
  const before = useSchedulesStore.getState().payments.find((p: any) => p.title === "Car EMI") ?? useSchedulesStore.getState().payments[0];
  if (!before) fail("no scheduled payment in the store to edit");
  out(`--- edit "${before.title}": change only the token`);
  out(`  before: ${describePayment(before)}`);
  // pages/SchedulesPage.tsx:44 wiring: payments/past from the store, editingId state, onEdit = setEditingId
  function Page() {
    const payments = useSchedulesStore((s: any) => s.payments);
    const past = useSchedulesStore((s: any) => s.past);
    const [editingId, setEditingId] = React.useState(null);
    return React.createElement(SchedulesPanel, { payments, past, editingId, onBack: () => {}, onEdit: setEditingId, onRevoke: () => {} });
  }
  await act(async () => root.render(React.createElement(Page)));
  const form = all(container, (n) => n.nodeName === "FORM" && n.getAttribute("aria-label") === before.title)[0];
  if (!form) fail(`no row form for ${before.title}`);
  const edit = all(form!, (n) => n.nodeName === "BUTTON" && label(n) === `Edit ${before.title}`)[0];
  if (!edit) fail(`no Edit button for ${before.title}`);
  await act(async () => props(edit!).onClick?.({ preventDefault() {}, stopPropagation() {} }));
  const select = all(form!, (n) => n.nodeName === "SELECT")[0]!;
  const amount = all(form!, (n) => n.nodeName === "INPUT")[0]!;
  out(`  clicked Edit: token picker ${props(select).disabled ? "disabled" : "enabled"} (${select.value}), amount field "${amount.value}"`);
  const newToken = before.token === "ETH" ? "USDC" : "ETH";
  select.value = newToken;
  await act(async () => props(select).onChange?.({ target: select, currentTarget: select }));
  const save = all(form!, (n) => n.nodeName === "BUTTON" && n.textContent.trim() === "Save")[0]!;
  out(`  picked ${newToken}: amount field still "${amount.value}", Save ${props(save).disabled ? "disabled" : "enabled"}, error shown: ${props(amount)["aria-invalid"] ? "yes" : "no"}`);
  let prevented = false;
  await act(async () => props(form!).onSubmit?.({ preventDefault() { prevented = true; }, target: form, currentTarget: form }));
  const after = useSchedulesStore.getState().payments.find((p: any) => p.id === before.id);
  out(`  saved (submit ${prevented ? "handled" : "not handled"}): store now has token=${after.token} amount=${after.amount}`);
  out(`  home card line: ${describePayment(after)}`);
  const carried = after.token !== before.token && after.amount === before.amount;
  out(`  -> ${carried ? `TOKEN CHANGED, NUMBER KEPT: ${before.amount} ${before.token} became ${after.amount} ${after.token}` : "amount not carried over"}`);
  vulnerable = carried;
  out(`\nRESULT: ${vulnerable ? `VULNERABLE: changing the token keeps the number (${before.amount} ${before.token} -> ${after.amount} ${after.token})` : "NOT REPRODUCED"}`);
  process.exit(vulnerable ? 1 : 0);
}

// ================================================================ newer: look for any edit path
const found: string[] = [];
const editWord = /update|edit|modify|change|amend|patch|set(?!tle)/i;
out("--- is there any way to change a schedule's token or amount and keep it?");

// 1. the rendered panel
const sample = { id: "s1", title: "Car EMI", amount: "0.25", token: "ETH", recurrence: "every month", nextLabel: "1 Jan, 09:00", paused: false, blocked: null };
await act(async () => root.render(React.createElement(SchedulesPanel, { payments: [sample], past: [], loading: false, error: null, onBack: () => {}, onRevoke: () => {} })));
const rowText = all(container, (n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(" | ");
const fields = all(container, (n) => ["SELECT", "INPUT", "TEXTAREA"].includes(n.nodeName)).map((n) => `${n.nodeName.toLowerCase()}[${label(n)}]`);
const buttons = all(container, (n) => n.nodeName === "BUTTON").map(label);
out(`  1. SchedulesPanel with one schedule renders: ${rowText}`);
out(`     buttons: ${buttons.map((b) => `"${b}"`).join(", ") || "none"}; editable fields: ${fields.join(", ") || "none"}`);
if (fields.length) found.push(`panel fields ${fields.join(", ")}`);
if (buttons.some((b) => /^edit\b/i.test(b))) found.push("an Edit button");
// the revoke menu, if any, opened: does it offer anything but pause/resume/cancel?
for (const b of all(container, (n) => n.nodeName === "BUTTON" && /revoke|more|menu/i.test(label(n)))) {
  await act(async () => props(b).onClick?.({ preventDefault() {}, stopPropagation() {} }));
}
const menu = all(container, (n) => n.getAttribute("role") === "menuitem").map(label);
if (menu.length) {
  out(`     menu items after opening it: ${menu.map((m) => `"${m}"`).join(", ")}`);
  if (menu.some((m) => editWord.test(m) && !/pause|resume|cancel/i.test(m))) found.push(`menu item ${menu.join(", ")}`);
}

// 2. the store
out(`  2. store actions: ${actions.join(", ")}`);
const storeEdits = actions.filter((a) => editWord.test(a));
if (storeEdits.length) found.push(`store ${storeEdits.join(", ")}`);

// 3. the feature's API module
const apiMod = await import(F + "features/schedules/api.ts");
const apiFns = Object.keys(apiMod).filter((k) => typeof apiMod[k] === "function");
out(`  3. features/schedules/api.ts functions: ${apiFns.join(", ")}`);
const apiEdits = apiFns.filter((k) => /schedule/i.test(k) && editWord.test(k));
if (apiEdits.length) found.push(`api ${apiEdits.join(", ")}`);

// 4. Tauri commands (Rust, read as source)
const bindings = existsSync(T + "bindings.rs") ? readFileSync(T + "bindings.rs", "utf8") : fail("src-tauri/src/bindings.rs not found");
const cmds = [...bindings.matchAll(/commands::(\w+)::(\w+)/g)].map((m) => `${m[1]}::${m[2]}`).filter((c) => /schedul/.test(c));
out(`  4. registered Tauri schedule commands (bindings.rs): ${cmds.map((c) => c.split("::")[1]).join(", ")}`);
const cmdEdits = cmds.filter((c) => editWord.test(c.split("::")[1]!));
if (cmdEdits.length) found.push(`Tauri ${cmdEdits.join(", ")}`);

// 5. terminal helper and Node bridge
const cli = existsSync(T + "storage_cli.rs") ? readFileSync(T + "storage_cli.rs", "utf8") : "";
const cliMethods = [...new Set([...cli.matchAll(/"(schedule[\w.]*)"\s*=>/g)].map((m) => m[1]!))];
const bridge = readFileSync(PAWS + "/backend/server/bridge.ts", "utf8");
const bridgeMethods = [...new Set([...bridge.matchAll(/"([\w.]*schedule[\w.]*)"\s*:/gi)].map((m) => m[1]!))];
out(`  5. paws-storage methods: ${cliMethods.join(", ") || "none"}; Node bridge methods: ${bridgeMethods.join(", ") || "none"}`);
const otherEdits = [...cliMethods, ...bridgeMethods].filter((m) => editWord.test(m.split(".").slice(1).join(".")));
if (otherEdits.length) found.push(`methods ${otherEdits.join(", ")}`);

// 6. SQL: does any UPDATE write a payment column?
const sqlSrc = readFileSync(T + "storage/schedules.rs", "utf8");
const PAYMENT_COLS = ["amount_wei", "max_amount_wei", "max_total_wei", "recipient", "chain_id", "asset", "token_address", "symbol", "account_address", "fee_cap_wei"];
const updates = [...sqlSrc.matchAll(/UPDATE\s+(scheduled_transactions|schedule_authorizations|scheduled_occurrences)\s+SET\s+([\s\S]*?)(?:\bWHERE\b|"\s*[,)])/g)];
const written = new Map<string, Set<string>>();
for (const u of updates) {
  const cols = [...u[2]!.replace(/\\\s*\n\s*/g, " ").matchAll(/\b([a-z_]+)\s*=/g)].map((m) => m[1]!);
  const set = written.get(u[1]!) ?? new Set();
  cols.forEach((c) => set.add(c));
  written.set(u[1]!, set);
}
const rawUpdates = (sqlSrc.match(/UPDATE\s+(scheduled_transactions|schedule_authorizations|scheduled_occurrences)\b/g) ?? []).length;
out(`  6. SQL in storage/schedules.rs: ${updates.length} of ${rawUpdates} UPDATE statements on the schedule tables parsed`);
for (const [table, cols] of written) out(`  6. UPDATE ${table} SET only: ${[...cols].sort().join(", ")}`);
const paymentWrites = [...written].flatMap(([t, cols]) => [...cols].filter((c) => PAYMENT_COLS.includes(c)).map((c) => `${t}.${c}`));
out(`     payment columns (${PAYMENT_COLS.join(", ")}) ever updated: ${paymentWrites.join(", ") || "none"}`);
if (paymentWrites.length) found.push(`SQL updates ${paymentWrites.join(", ")}`);
if (updates.length === 0 || updates.length !== rawUpdates) fail("found no UPDATE statements in storage/schedules.rs: the scan did not work, cannot conclude");

await act(async () => root.unmount());
if (found.length) {
  out(`\nedit path(s) found that this script does not drive: ${found.join("; ")}`);
  out("RESULT: COULD NOT DECIDE (an edit path exists; test it)");
  process.exit(2);
}
out(`\n  -> no edit path: the only changes are pause / resume / cancel; a different token or amount means a new schedule (create_schedule, reviewed and approved with the PIN)`);
out(`\nRESULT: NOT REPRODUCED (fixed by removal: schedules can no longer be edited)`);
process.exit(0);
