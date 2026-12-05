// @pipeline voice-input
/**
 * Voice-input benchmark: Whisper Base via whisper.cpp with /voice's own arguments (whisperArgs) and audio
 * conversion (convertToWhisperWav), English and Spanish, plus the local Spanish-to-English translator, on
 * SYNTHETIC speech from macOS `say` (pinned voices). No microphone and no human speakers: the numbers describe
 * these voices on this machine, not real users.
 *
 *   caffeinate -is pnpm --filter @paws/core voice-bench [--out docs/voice-benchmark-base.md]
 *
 * 1. Latency: English and Spanish clips of about 2/5/10/20 s. Per clip, FRESH_RUNS fresh whisper-cli processes
 *    (what /voice does: load the model, transcribe, exit), then one process given the file WARM_RUNS + 1 times
 *    (-f repeated, so the model loads once): the first file is dropped and each later one is timed from
 *    whisper-cli's "main: processing" line to the next, read from its stderr as it streams. whisper.cpp
 *    prints its own timings once per process (summed), so per-file times can't come from it.
 * 2. Conditions: the English and Spanish items of the 2026-11-25 report (speed, noise, accents, code-switching),
 *    one fresh run each. The noise is seeded.
 * 3. Translation (Spanish only), measured apart from transcription: the reference Spanish text translated
 *    (translation alone), and Whisper's transcript translated (what /voice does); each with the value check
 *    (translate.ts) and whether the intent layer reads the spoken amount and tokens from the English.
 * 4. Hindi is out of scope: the Hindi clips run once each, only to show that /voice refuses them.
 * 5. Sensitivity: the latency clips with the GPU allowed and with 8 threads. Not /voice's settings.
 * Peak memory: `/usr/bin/time -l` per whisper process; the translator's from this process (it runs in-process,
 * as in the harness). The OS page cache is not purged (that needs sudo), so after the first run the model file
 * is likely cached. Audio and whisper output are deleted at the end. Before every timed item it waits while the
 * Mac is on battery or in Low Power Mode (a closed lid on battery sleeps the Mac despite caffeinate).
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { classifyIntent } from "../src/pipeline/intent";
import { setTimeout as sleep } from "node:timers/promises";
import { languageProblem } from "../cli/harness/voice";
import { checkWav, convertToWhisperWav, WHISPER_FORMAT_ARGS } from "../src/speech/audio";
import { TRANSLATOR, voiceConfig, WHISPER_BASE, type VoiceConfig } from "../src/speech/config";
import { OpusMtTranslator, translateChecked } from "../src/speech/translate";
import { cleanTranscript, whisperArgs, WhisperJson } from "../src/speech/transcriber";
import { MODELS_DIR, REPO_ROOT } from "../cli/paws/context";

const FRESH_RUNS = 3;
const WARM_RUNS = 5;

interface Clip {
  id: string;
  /** Latency set ("English (general)", …) or the condition of a conditions item. */
  set: string;
  /** Expected language(s), comma-separated. */
  lang: string;
  /** What Whisper should write (digits, symbols), for WER/CER. */
  ref: string;
  /** [voice, text for `say`, words per minute?], concatenated. `say` text may spell symbols ("E T H"). */
  parts: [voice: string, text: string, rate?: number][];
  noise?: boolean;
  /** Wallet values the intent layer should read from the transcript. */
  values?: { amount?: string; tokens: string[] };
  /** Spanish clips: a reference English translation (for the translation's word error rate). */
  en?: string;
}

// pinned voices: a different voice is different audio
const EN = "Samantha";
const ES = "Eddy (Spanish (Spain))";
const HI = "Lekha (Hindi (India))";

const LATENCY: Clip[] = [
  { id: "en-gen-2", set: "English (general)", lang: "en", ref: "The weather is really lovely today.", parts: [[EN, "The weather is really lovely today."]] },
  { id: "en-gen-5", set: "English (general)", lang: "en", ref: "I am planning to visit my grandmother this weekend and bring her a basket of fresh fruit from the market.", parts: [[EN, "I am planning to visit my grandmother this weekend and bring her a basket of fresh fruit from the market."]] },
  {
    id: "en-gen-10",
    set: "English (general)",
    lang: "en",
    ref: "Yesterday I walked to the library, borrowed two books about ancient history, and then met an old friend for coffee near the river, where we talked for hours before I finally headed home.",
    parts: [[EN, "Yesterday I walked to the library, borrowed two books about ancient history, and then met an old friend for coffee near the river, where we talked for hours before I finally headed home."]],
  },
  {
    id: "en-gen-20",
    set: "English (general)",
    lang: "en",
    ref: "Every morning I wake up early, make a cup of tea, and read the news for a while. Then I take the bus to work, where I spend most of the day writing reports, answering emails and meeting colleagues. In the evening I like to cook dinner, call my family, read a few pages of a novel, and go for a short walk around the park before bed.",
    parts: [[EN, "Every morning I wake up early, make a cup of tea, and read the news for a while. Then I take the bus to work, where I spend most of the day writing reports, answering emails and meeting colleagues. In the evening I like to cook dinner, call my family, read a few pages of a novel, and go for a short walk around the park before bed."]],
  },
  { id: "en-eth-2", set: "English (Ethereum)", lang: "en", ref: "Show me my ETH balance.", parts: [[EN, "Show me my E T H balance."]], values: { tokens: ["ETH"] } },
  {
    id: "en-eth-5",
    set: "English (Ethereum)",
    lang: "en",
    ref: "Send 0.01 ETH to my savings account on Sepolia, please.",
    parts: [[EN, "Send zero point zero one E T H to my savings account on Sepolia, please."]],
    values: { amount: "0.01", tokens: ["ETH"] },
  },
  {
    id: "en-eth-10",
    set: "English (Ethereum)",
    lang: "en",
    ref: "Swap 0.05 ETH for USDC on Sepolia with half a percent slippage, then show me the status of that transaction and the fee I paid.",
    parts: [[EN, "Swap zero point zero five E T H for U S D C on Sepolia with half a percent slippage, then show me the status of that transaction and the fee I paid."]],
    values: { amount: "0.05", tokens: ["ETH", "USDC"] },
  },
  {
    id: "en-eth-20",
    set: "English (Ethereum)",
    lang: "en",
    ref: "I would like to check my Ethereum balance on Sepolia, then send a small payment of 0.005 ETH to my friend, and after that please show me the status of my last transaction, the current gas price on the network, and the price of one ETH in dollars. Please also list my pending transactions.",
    parts: [
      [
        EN,
        "I would like to check my Ethereum balance on Sepolia, then send a small payment of zero point zero zero five E T H to my friend, and after that please show me the status of my last transaction, the current gas price on the network, and the price of one E T H in dollars. Please also list my pending transactions.",
      ],
    ],
    values: { amount: "0.005", tokens: ["ETH"] },
  },
  { id: "es-2", set: "Spanish", lang: "es", ref: "Muéstrame mi saldo, por favor.", en: "Show me my balance, please.", parts: [[ES, "Muéstrame mi saldo, por favor."]] },
  {
    id: "es-5",
    set: "Spanish",
    lang: "es",
    ref: "Quiero enviar un poco de Ethereum a mi cuenta de ahorros en Sepolia esta misma tarde, por favor.",
    en: "I want to send some Ethereum to my savings account on Sepolia this afternoon, please.",
    parts: [[ES, "Quiero enviar un poco de Ethereum a mi cuenta de ahorros en Sepolia esta misma tarde, por favor."]],
  },
  {
    id: "es-10",
    set: "Spanish",
    lang: "es",
    ref: "Me gustaría revisar mi saldo de Ethereum en Sepolia y después ver el estado de mi última transacción en la red, y también el precio actual del gas, lo antes posible.",
    en: "I would like to check my Ethereum balance on Sepolia and then see the status of my last transaction on the network, and also the current gas price, as soon as possible.",
    parts: [[ES, "Me gustaría revisar mi saldo de Ethereum en Sepolia y después ver el estado de mi última transacción en la red, y también el precio actual del gas, lo antes posible."]],
  },
  {
    id: "es-20",
    set: "Spanish",
    lang: "es",
    ref: "Me gustaría revisar mi saldo de Ethereum en Sepolia, después enviar un pequeño pago a mi amigo y luego ver el estado de mi última transacción y el precio actual del gas en la red, porque quiero saber cuánto me va a costar. También quiero ver el historial de mis pagos de este mes y cuánto gasté en comisiones la semana pasada.",
    en: "I would like to check my Ethereum balance on Sepolia, then send a small payment to my friend and then see the status of my last transaction and the current gas price on the network, because I want to know how much it will cost me. I also want to see the history of my payments this month and how much I spent on fees last week.",
    parts: [
      [
        ES,
        "Me gustaría revisar mi saldo de Ethereum en Sepolia, después enviar un pequeño pago a mi amigo y luego ver el estado de mi última transacción y el precio actual del gas en la red, porque quiero saber cuánto me va a costar. También quiero ver el historial de mis pagos de este mes y cuánto gasté en comisiones la semana pasada.",
      ],
    ],
  },
  { id: "hi-2", set: "Hindi", lang: "hi", ref: "कृपया मेरा बैलेंस दिखाओ।", parts: [[HI, "कृपया मेरा बैलेंस दिखाओ।"]] },
  { id: "hi-5", set: "Hindi", lang: "hi", ref: "मुझे आज शाम अपने बचत खाते में थोड़ा सा पैसा भेजना है, कृपया मदद करो।", parts: [[HI, "मुझे आज शाम अपने बचत खाते में थोड़ा सा पैसा भेजना है, कृपया मदद करो।"]] },
  {
    id: "hi-10",
    set: "Hindi",
    lang: "hi",
    ref: "मैं अपना बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद पिछले लेनदेन की स्थिति दिखाओ, और नेटवर्क की फीस भी बताओ।",
    parts: [[HI, "मैं अपना बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद पिछले लेनदेन की स्थिति दिखाओ, और नेटवर्क की फीस भी बताओ।"]],
  },
  {
    id: "hi-20",
    set: "Hindi",
    lang: "hi",
    ref: "मैं अपना बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद मेरे पिछले लेनदेन की स्थिति और नेटवर्क पर गैस की कीमत दिखाओ, क्योंकि मुझे जानना है कि कितना खर्च होगा। मुझे इस महीने के सारे भुगतानों का इतिहास भी देखना है, और पिछले हफ्ते की फीस भी बताओ।",
    parts: [
      [
        HI,
        "मैं अपना बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद मेरे पिछले लेनदेन की स्थिति और नेटवर्क पर गैस की कीमत दिखाओ, क्योंकि मुझे जानना है कि कितना खर्च होगा। मुझे इस महीने के सारे भुगतानों का इतिहास भी देखना है, और पिछले हफ्ते की फीस भी बताओ।",
      ],
    ],
  },
];

/** Spanish wallet commands with values: the translation's transaction-critical test (with spelled-out numbers, as people say them). */
const ES_ETH: Clip[] = [
  { id: "es-eth-send", set: "Spanish (Ethereum)", lang: "es", ref: "Envía 0.01 ETH a Bob.", en: "Send 0.01 ETH to Bob.", parts: [[ES, "Envía cero punto cero uno E T H a Bob."]], values: { amount: "0.01", tokens: ["ETH"] } },
  { id: "es-eth-ens", set: "Spanish (Ethereum)", lang: "es", ref: "Quiero enviar 0.005 ETH a alice.eth en Sepolia.", en: "I want to send 0.005 ETH to alice.eth on Sepolia.", parts: [[ES, "Quiero enviar cero punto cero cero cinco E T H a alice punto eth en Sepolia."]], values: { amount: "0.005", tokens: ["ETH"] } },
  { id: "es-eth-swap", set: "Spanish (Ethereum)", lang: "es", ref: "Cambia 1.25 USDC por ETH en Sepolia.", en: "Swap 1.25 USDC for ETH on Sepolia.", parts: [[ES, "Cambia uno punto dos cinco U S D C por E T H en Sepolia."]], values: { amount: "1.25", tokens: ["USDC", "ETH"] } },
  { id: "es-eth-usdt", set: "Spanish (Ethereum)", lang: "es", ref: "Envía 10 USDT a Alicia en Arbitrum.", en: "Send 10 USDT to Alicia on Arbitrum.", parts: [[ES, "Envía diez U S D T a Alicia en Arbitrum."]], values: { amount: "10", tokens: ["USDT"] } },
  { id: "es-eth-schedule", set: "Spanish (Ethereum)", lang: "es", ref: "Programa un pago de 0.02 ETH a Carlos cada lunes.", en: "Schedule a payment of 0.02 ETH to Carlos every Monday.", parts: [[ES, "Programa un pago de cero punto cero dos E T H a Carlos cada lunes."]], values: { amount: "0.02", tokens: ["ETH"] } },
  { id: "es-eth-balance", set: "Spanish (Ethereum)", lang: "es", ref: "¿Cuál es mi saldo de ETH en Sepolia?", en: "What is my ETH balance on Sepolia?", parts: [[ES, "¿Cuál es mi saldo de E T H en Sepolia?"]], values: { tokens: ["ETH"] } },
];

// the 2026-11-25 05:55 items, unchanged (texts, voices, rates), so they compare like with like
const C_HI = "Lekha (Hindi (India))";
const C_ES = "Eddy (Spanish (Spain))";
const C_ES_MX = "Paulina";
const C_EN = "Samantha (English (US))";
const C_EN_IN = "Aman";
const C_EN_GB = "Daniel";
const CONDITIONS: Clip[] = [
  { id: "hi", lang: "hi", set: "clean", ref: "मुझे मेरा Ethereum balance बताओ।", parts: [[C_HI, "मुझे मेरा Ethereum balance बताओ।"]] },
  { id: "es", lang: "es", set: "clean", ref: "Quiero conocer mi balance de Ethereum.", parts: [[C_ES, "Quiero conocer mi balance de Ethereum."]] },
  { id: "en", lang: "en", set: "clean", ref: "Show me my Ethereum balance.", parts: [[C_EN, "Show me my Ethereum balance."]] },
  { id: "hi+en", lang: "hi", set: "code-switch", ref: "मेरा Sepolia wallet balance check करो।", parts: [[C_HI, "मेरा Sepolia wallet balance check करो।"]] },
  { id: "es+en", lang: "es", set: "code-switch", ref: "Quiero revisar mi wallet balance.", parts: [[C_ES, "Quiero revisar mi wallet balance."]] },
  {
    id: "hi+es",
    lang: "hi,es",
    set: "code-switch (two voices)",
    ref: "मुझे मेरा balance बताओ quiero enviar ethereum",
    parts: [
      [C_HI, "मुझे मेरा balance बताओ।"],
      [C_ES, "Quiero enviar ethereum."],
    ],
  },
  { id: "en-fast", lang: "en", set: "fast (260 wpm)", ref: "Show me my Ethereum balance on Sepolia right now.", parts: [[C_EN, "Show me my Ethereum balance on Sepolia right now.", 260]] },
  { id: "es-fast", lang: "es", set: "fast (260 wpm)", ref: "Quiero conocer mi balance de Ethereum ahora mismo.", parts: [[C_ES, "Quiero conocer mi balance de Ethereum ahora mismo.", 260]] },
  { id: "hi-fast", lang: "hi", set: "fast (260 wpm)", ref: "मुझे अभी मेरा बैलेंस बताओ।", parts: [[C_HI, "मुझे अभी मेरा बैलेंस बताओ।", 260]] },
  { id: "en-slow", lang: "en", set: "slow (110 wpm)", ref: "Show me my Ethereum balance.", parts: [[C_EN, "Show me my Ethereum balance.", 110]] },
  { id: "hi-slow", lang: "hi", set: "slow (110 wpm)", ref: "मुझे मेरा बैलेंस बताओ।", parts: [[C_HI, "मुझे मेरा बैलेंस बताओ।", 110]] },
  { id: "en-noise", lang: "en", set: "pink noise", ref: "Show me my Ethereum balance.", parts: [[C_EN, "Show me my Ethereum balance."]], noise: true },
  { id: "es-noise", lang: "es", set: "pink noise", ref: "Quiero conocer mi balance de Ethereum.", parts: [[C_ES, "Quiero conocer mi balance de Ethereum."]], noise: true },
  { id: "hi-noise", lang: "hi", set: "pink noise", ref: "मुझे मेरा बैलेंस बताओ।", parts: [[C_HI, "मुझे मेरा बैलेंस बताओ।"]], noise: true },
  { id: "en-IN", lang: "en", set: "accent en-IN", ref: "Show me my Ethereum balance.", parts: [[C_EN_IN, "Show me my Ethereum balance."]] },
  { id: "en-GB", lang: "en", set: "accent en-GB", ref: "Show me my Ethereum balance.", parts: [[C_EN_GB, "Show me my Ethereum balance."]] },
  { id: "es-MX", lang: "es", set: "accent es-MX", ref: "Quiero conocer mi balance de Ethereum.", parts: [[C_ES_MX, "Quiero conocer mi balance de Ethereum."]] },
  { id: "en-pauses", lang: "en", set: "pauses (1.2 s)", ref: "Send point zero one ETH to my savings account.", parts: [[C_EN, "Send point zero one ETH [[slnc 1200]] to my savings [[slnc 1200]] account."]] },
  { id: "en-tech", lang: "en", set: "technical", ref: "Swap 0.01 ETH to USDC on Sepolia with 50 basis points slippage.", parts: [[C_EN, "Swap 0.01 ETH to USDC on Sepolia with 50 basis points slippage."]] },
  { id: "es-tech", lang: "es", set: "technical", ref: "Cambia 0,01 ETH por USDC en Sepolia.", parts: [[C_ES, "Cambia 0,01 ETH por USDC en Sepolia."]] },
  { id: "hi-tech", lang: "hi", set: "technical", ref: "Sepolia पर 0.01 ETH को USDC में swap करो।", parts: [[C_HI, "Sepolia पर 0.01 ETH को USDC में swap करो।"]] },
  {
    id: "en-long",
    lang: "en",
    set: "long (~20 s)",
    ref: "I would like to check my Ethereum balance on Sepolia, then send a small payment of point zero zero five ETH to my friend, and after that please show me the status of my last transaction and the current gas price on the network.",
    parts: [[C_EN, "I would like to check my Ethereum balance on Sepolia, then send a small payment of point zero zero five ETH to my friend, and after that please show me the status of my last transaction and the current gas price on the network."]],
  },
  {
    id: "es-long",
    lang: "es",
    set: "long (~20 s)",
    ref: "Me gustaría revisar mi saldo de Ethereum en Sepolia, después enviar un pequeño pago a mi amigo y luego ver el estado de mi última transacción y el precio actual del gas en la red.",
    parts: [[C_ES, "Me gustaría revisar mi saldo de Ethereum en Sepolia, después enviar un pequeño pago a mi amigo y luego ver el estado de mi última transacción y el precio actual del gas en la red."]],
  },
  {
    id: "hi-long",
    lang: "hi",
    set: "long (~20 s)",
    ref: "मैं Sepolia पर अपना Ethereum बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद मेरे पिछले लेनदेन की स्थिति और नेटवर्क पर गैस की कीमत दिखाओ।",
    parts: [[C_HI, "मैं Sepolia पर अपना Ethereum बैलेंस देखना चाहता हूँ, फिर अपने दोस्त को एक छोटा भुगतान भेजना है, और उसके बाद मेरे पिछले लेनदेन की स्थिति और नेटवर्क पर गैस की कीमत दिखाओ।"]],
  },
];

// ---- accuracy -------------------------------------------------------------------------------------

/** Lowercase, Unicode NFC, no punctuation (incl. ।, ¿, ¡), single spaces. */
export function normalise(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[.,!?¿¡;:"'()«»\-–—।॥]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = row;
  }
  return prev[b.length] ?? 0;
}

export const wer = (ref: string, hyp: string) => {
  const r = normalise(ref).split(" ").filter(Boolean);
  return r.length ? editDistance(r, normalise(hyp).split(" ").filter(Boolean)) / r.length : 0;
};
export const cer = (ref: string, hyp: string) => {
  const r = [...normalise(ref).replace(/ /g, "")];
  return r.length ? editDistance(r, [...normalise(hyp).replace(/ /g, "")]) / r.length : 0;
};

const decimal = (s: string) => {
  const m = /^(\d*)[.,]?(\d*)$/.exec(s.trim());
  return m ? `${(m[1] ?? "").replace(/^0+/, "")}.${(m[2] ?? "").replace(/0+$/, "")}` : s;
};

/** Whether the intent layer reads the expected amount and tokens from the transcript (what the review card would show). */
async function valueCheck(hyp: string, want: Clip["values"]): Promise<string> {
  if (!want) return "-";
  const slots = (await classifyIntent(hyp)).tasks.flatMap((t) => Object.entries(t.slots));
  const amounts = slots.filter(([k]) => k === "amount").map(([, s]) => s.value);
  const tokens = slots.filter(([k]) => k === "token" || k === "from_token" || k === "to_token").map(([, s]) => s.value.toUpperCase());
  const wrong: string[] = [];
  if (want.amount && !amounts.some((a) => decimal(a) === decimal(want.amount ?? ""))) wrong.push(`amount read as ${amounts.join("/") || "nothing"}, said ${want.amount}`);
  for (const t of want.tokens) if (!tokens.includes(t)) wrong.push(`${t} not read (read: ${tokens.join("/") || "nothing"})`);
  return wrong.length ? `✗ ${wrong.join("; ")}` : "✓";
}

// ---- running whisper-cli --------------------------------------------------------------------------

interface Proc {
  wallMs: number;
  stderr: string;
  /** ms after start at which each "main: processing" line arrived. */
  marks: number[];
}

function runTimed(cfg: VoiceConfig, args: string[]): Promise<Proc> {
  return new Promise((done, fail) => {
    const t0 = performance.now();
    const child = spawn("/usr/bin/time", ["-l", cfg.whisperBin, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let partial = "";
    const marks: number[] = [];
    child.stderr.on("data", (d: Buffer) => {
      const at = performance.now() - t0;
      stderr += d.toString();
      const lines = (partial + d.toString()).split("\n");
      partial = lines.pop() ?? "";
      for (const l of lines) if (l.startsWith("main: processing '")) marks.push(at);
    });
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done({ wallMs: performance.now() - t0, stderr, marks }) : fail(new Error(`whisper-cli exited ${code}: ${stderr.slice(-400)}`))));
  });
}

const num = (re: RegExp, s: string) => {
  const m = re.exec(s);
  return m ? Number(m[1]) : null;
};

function processStats(stderr: string) {
  return {
    loadMs: num(/load time\s*=\s*([0-9.]+)\s*ms/, stderr),
    peakRssMb: (num(/(\d+)\s+maximum resident set size/, stderr) ?? 0) / 2 ** 20,
    footprintMb: (num(/(\d+)\s+peak memory footprint/, stderr) ?? 0) / 2 ** 20,
    backend: /using (\w+) backend/.exec(stderr.split("\n").find((l) => l.startsWith("whisper_backend_init_gpu: using")) ?? "")?.[1] ?? "CPU",
  };
}

function readOutput(jsonPath: string, stderr: string) {
  const parsed = WhisperJson.parse(JSON.parse(readFileSync(jsonPath, "utf8")));
  rmSync(jsonPath);
  const p = /auto-detected language:\s*([a-z]+)\s*\(p\s*=\s*([0-9.]+)\)/.exec(stderr);
  return { text: cleanTranscript(parsed.transcription.map((s) => s.text)), lang: parsed.result?.language ?? p?.[1] ?? "?", p: p ? Number(p[2]) : null };
}

/** One fresh whisper-cli process with /voice's exact arguments. */
async function fresh(cfg: VoiceConfig, wav: string) {
  const base = `${wav}.fresh`;
  const proc = await runTimed(cfg, whisperArgs(cfg, wav, base));
  return { wallMs: proc.wallMs, ...processStats(proc.stderr), ...readOutput(`${base}.json`, proc.stderr) };
}

/** One process, the file WARM_RUNS + 1 times: per-file times from the stream, the first dropped. */
async function warm(cfg: VoiceConfig, wav: string) {
  const files = Array.from({ length: WARM_RUNS + 1 }, (_, i) => {
    const f = `${wav}.w${i}.wav`;
    copyFileSync(wav, f);
    return f;
  });
  // /voice's arguments, with every file after -f and whisper-cli's default output names (<file>.json)
  const args = whisperArgs(cfg, files[0] ?? wav, "");
  args.splice(args.indexOf("-of"), 2);
  args.splice(args.indexOf("-f") + 2, 0, ...files.slice(1).flatMap((f) => ["-f", f]));
  const proc = await runTimed(cfg, args);
  if (proc.marks.length !== files.length) throw new Error(`expected ${files.length} "processing" lines from whisper-cli, got ${proc.marks.length}`);
  const ends = [...proc.marks.slice(1), proc.wallMs];
  const perFile = proc.marks.map((m, i) => (ends[i] ?? m) - m);
  const texts = files.map((f) => readOutput(`${f}.json`, proc.stderr).text);
  for (const f of files) rmSync(f);
  return { warmMs: perFile.slice(1), startupMs: proc.marks[0] ?? 0, sameText: texts.every((t) => t === texts[0]), ...processStats(proc.stderr) };
}

async function synth(work: string, c: Clip): Promise<{ wav: string; audioMs: number }> {
  const pieces = c.parts.map(([voice, text, rate], i) => {
    const aiff = join(work, `${c.id}-${i}.aiff`);
    execFileSync("say", ["-v", voice, ...(rate ? ["-r", String(rate)] : []), "-o", aiff, text]);
    return aiff;
  });
  let joined = pieces[0] ?? "";
  if (pieces.length > 1) {
    const list = join(work, `${c.id}.txt`);
    writeFileSync(list, pieces.map((p) => `file '${p}'`).join("\n"));
    joined = join(work, `${c.id}-joined.aiff`);
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined]);
  }
  const wav = join(work, `${c.id}.wav`);
  if (c.noise) {
    // pink noise about 10 dB below the speech, seeded so every run hears the same noise
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", joined, "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.06:seed=42", "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first:weights=1 1", ...WHISPER_FORMAT_ARGS, wav]);
  } else {
    await convertToWhisperWav("ffmpeg", joined, wav); // what `pnpm harness voice --file` does
  }
  return { wav, audioMs: checkWav(wav).durationMs };
}

// ---- power ----------------------------------------------------------------------------------------

const pmset = (...args: string[]) => execFileSync("pmset", args, { encoding: "utf8" });

/** Waits while the Mac is on battery or in Low Power Mode: a closed lid on battery sleeps it despite caffeinate, and either distorts wall times. */
async function onAc(log: (s: string) => void): Promise<void> {
  for (let said = false; ; said = true) {
    const why = !pmset("-g", "batt").includes("'AC Power'") ? "on battery" : /lowpowermode\s+1/.test(pmset("-g")) ? "Low Power Mode is on" : "";
    if (!why) return;
    if (!said) log(`${why}: waiting (plug in the charger, keep the lid open, run under \`caffeinate -is\`)`);
    await sleep(30_000);
  }
}

// ---- report ---------------------------------------------------------------------------------------

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const s1 = (ms: number) => (ms / 1000).toFixed(2);
const range = (xs: readonly number[]) => `${s1(mean(xs))} (${s1(Math.min(...xs))}–${s1(Math.max(...xs))})`;
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const cell = (s: string) => s.replace(/\|/g, "/");

type LatencyRow = Awaited<ReturnType<typeof measureLatency>>;

async function measureLatency(cfg: VoiceConfig, c: Clip, wav: string, audioMs: number) {
  const runs: Awaited<ReturnType<typeof fresh>>[] = [];
  for (let i = 0; i < FRESH_RUNS; i++) runs.push(await fresh(cfg, wav));
  const w = await warm(cfg, wav);
  const first = runs[0];
  if (!first) throw new Error("no fresh run");
  return {
    id: c.id,
    set: c.set,
    expectedLang: c.lang,
    detected: first.lang,
    p: first.p,
    audioMs,
    freshMs: runs.map((r) => r.wallMs),
    warmMs: w.warmMs,
    warmStartupMs: w.startupMs,
    warmSameText: w.sameText,
    loadMs: runs.map((r) => r.loadMs ?? Number.NaN),
    peakRssMb: Math.max(...runs.map((r) => r.peakRssMb)),
    footprintMb: Math.max(...runs.map((r) => r.footprintMb)),
    warmPeakRssMb: w.peakRssMb,
    backend: first.backend,
    wer: wer(c.ref, first.text),
    cer: cer(c.ref, first.text),
    values: await valueCheck(first.text, c.values),
    ref: c.ref,
    hyp: first.text,
  };
}

function latencyTable(rows: readonly LatencyRow[]): string[] {
  const out = [
    "| Language | Clip | Audio s | First fresh s | Fresh s, mean (min–max) | Warm s, mean (min–max) | RTF fresh | RTF warm | Throughput fresh | Throughput warm | WER | CER | Values read | Transcript |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
  ];
  for (const r of rows) {
    const f = mean(r.freshMs);
    const w = mean(r.warmMs);
    out.push(
      `| ${r.set} | ${r.id} | ${s1(r.audioMs)} | ${s1(r.freshMs[0] ?? 0)} | ${range(r.freshMs)} | ${range(r.warmMs)} | ${(f / r.audioMs).toFixed(2)} | ${(w / r.audioMs).toFixed(2)} | ${(r.audioMs / f).toFixed(2)} | ${(r.audioMs / w).toFixed(2)} | ${pct(r.wer)} | ${pct(r.cer)} | ${cell(r.values)} | ${cell(r.hyp)} |`,
    );
  }
  return out;
}

function perLanguage(rows: readonly LatencyRow[]): string[] {
  const out = ["| Language | Clips | Mean WER | Mean CER | Language detected right | Values read right | Fresh s, mean | Warm s, mean |", "|---|---:|---:|---:|---:|---:|---:|---:|"];
  for (const set of [...new Set(rows.map((r) => r.set))]) {
    const rs = rows.filter((r) => r.set === set);
    const withValues = rs.filter((r) => r.values !== "-");
    out.push(
      `| ${set} | ${rs.length} | ${pct(mean(rs.map((r) => r.wer)))} | ${pct(mean(rs.map((r) => r.cer)))} | ${rs.filter((r) => r.expectedLang.split(",").includes(r.detected)).length}/${rs.length} | ${withValues.length ? `${withValues.filter((r) => r.values === "✓").length}/${withValues.length}` : "-"} | ${s1(mean(rs.flatMap((r) => r.freshMs)))} | ${s1(mean(rs.flatMap((r) => r.warmMs)))} |`,
    );
  }
  return out;
}

function sha256(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", fail)
      .on("end", () => done(h.digest("hex")));
  });
}

const firstLine = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0] ?? "?";

async function main() {
  if (process.platform !== "darwin") throw new Error("the benchmark synthesises speech with macOS `say`; run it on macOS");
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(name);
    return resolve(i > 0 ? (process.argv[i + 1] ?? fallback) : fallback);
  };
  const out = arg("--out", join(REPO_ROOT, "docs", "voice-benchmark-base.md"));
  const cfg = voiceConfig(MODELS_DIR);
  const started = new Date();
  const work = mkdtempSync(join(tmpdir(), "paws-voice-bench-"));
  const log = (s: string) => process.stderr.write(`${s}\n`);
  try {
    const active = LATENCY.filter((c) => c.lang !== "hi");
    const clips = new Map<string, { wav: string; audioMs: number }>();
    for (const c of [...LATENCY, ...ES_ETH]) clips.set(c.id, await synth(work, c));

    const latency: LatencyRow[] = [];
    for (const c of active) {
      const a = clips.get(c.id);
      if (!a) throw new Error(c.id);
      await onAc(log);
      latency.push(await measureLatency(cfg, c, a.wav, a.audioMs));
      log(`latency ${c.id} done`);
    }

    const conditions = [];
    for (const c of CONDITIONS.filter((x) => !x.lang.split(",").includes("hi"))) {
      const a = await synth(work, c);
      await onAc(log);
      const r = await fresh(cfg, a.wav);
      conditions.push({ id: c.id, condition: c.set, expectedLang: c.lang, detected: r.lang, p: r.p, wer: wer(c.ref, r.text), cer: cer(c.ref, r.text), audioMs: a.audioMs, wallMs: r.wallMs, loadMs: r.loadMs, peakRssMb: r.peakRssMb, hyp: r.text });
      log(`condition ${c.id} done`);
    }

    // translation, apart from transcription: the translator runs in this process, as in the harness
    const rssBefore = process.memoryUsage().rss;
    const t0 = performance.now();
    const translator = await OpusMtTranslator.load(MODELS_DIR, cfg.translatorDir);
    const translatorLoadMs = performance.now() - t0;
    const rssLoaded = process.memoryUsage().rss;
    const translation = [];
    for (const c of [...active.filter((x) => x.lang === "es"), ...ES_ETH]) {
      const a = clips.get(c.id);
      if (!a) throw new Error(c.id);
      await onAc(log);
      const text = await translateChecked(c.ref, translator); // translation alone
      const measured = latency.find((r) => r.id === c.id);
      let heard: { hyp: string; detected: string; p: number | null; freshMs: number[] };
      if (measured) heard = measured;
      else {
        const r = await fresh(cfg, a.wav);
        heard = { hyp: r.text, detected: r.lang, p: r.p, freshMs: [r.wallMs] };
      }
      const refused = languageProblem({ language: heard.detected, languageProbability: heard.p });
      const speech = refused ? null : await translateChecked(heard.hyp, translator); // what /voice does
      translation.push({
        id: c.id,
        set: c.set,
        ref: c.ref,
        refEn: c.en ?? "",
        text: { english: text.english, problems: text.problems, ms: text.translationMs, wer: wer(c.en ?? "", text.english), values: await valueCheck(text.english, c.values) },
        transcript: heard.hyp,
        detected: heard.detected,
        p: heard.p,
        transcriptionWer: wer(c.ref, heard.hyp),
        refused,
        speech: speech && { english: speech.english, problems: speech.problems, ms: speech.translationMs, wer: wer(c.en ?? "", speech.english), values: await valueCheck(speech.english, c.values) },
        endToEndMs: (heard.freshMs[0] ?? 0) + (speech?.translationMs ?? 0),
      });
      log(`translation ${c.id} done`);
    }
    const translatorPeakRssMb = process.resourceUsage().maxRSS / 1024;

    // Hindi is out of scope: each Hindi clip once, to show it is refused
    const hindi = [];
    for (const c of [...LATENCY, ...CONDITIONS].filter((x) => x.lang === "hi")) {
      const a = clips.get(c.id) ?? (await synth(work, c));
      await onAc(log);
      const r = await fresh(cfg, a.wav);
      hindi.push({ id: c.id, detected: r.lang, p: r.p, refused: languageProblem({ language: r.lang, languageProbability: r.p }), hyp: r.text });
      log(`hindi ${c.id} done`);
    }

    const sensitivity: { config: string; rows: LatencyRow[] }[] = [];
    for (const [config, alt] of [
      ["GPU allowed (Metal; PAWS_WHISPER_GPU=1)", { ...cfg, gpu: true }],
      ["8 CPU threads (PAWS_WHISPER_THREADS=8)", { ...cfg, threads: 8 }],
    ] as const) {
      const rows: LatencyRow[] = [];
      for (const c of active) {
        const a = clips.get(c.id);
        if (!a) throw new Error(c.id);
        await onAc(log);
        rows.push(await measureLatency(alt, c, a.wav, a.audioMs));
        log(`sensitivity ${config} ${c.id} done`);
      }
      sensitivity.push({ config, rows });
    }

    const model = statSync(cfg.modelPath);
    const allLoads = latency.flatMap((r) => r.loadMs).filter((x) => !Number.isNaN(x));
    const env = {
      generated: started.toISOString(),
      machine: `${cpus()[0]?.model ?? "?"}, ${cpus().length} cores, ${(totalmem() / 2 ** 30).toFixed(0)} GB RAM`,
      os: `macOS ${firstLine("sw_vers", ["-productVersion"])} (${firstLine("sw_vers", ["-buildVersion"])})`,
      whisperCpp: firstLine(cfg.whisperBin, ["--version"]),
      ffmpeg: firstLine("ffmpeg", ["-version"]),
      model: `${relative(REPO_ROOT, cfg.modelPath)} (${WHISPER_BASE.name}, multilingual, ggml F16 as published by whisper.cpp)`,
      translator: `${relative(REPO_ROOT, cfg.translatorDir)} (${TRANSLATOR.name}, ${TRANSLATOR.licence}, Xenova ONNX export fp32, revision ${TRANSLATOR.revision.slice(0, 7)}, ${(TRANSLATOR.files.reduce((x, f) => x + f.bytes, 0) / 2 ** 20).toFixed(0)} MiB)`,
      modelBytes: model.size,
      modelSha256: await sha256(cfg.modelPath),
      threads: cfg.threads,
      gpu: cfg.gpu,
      args: whisperArgs(cfg, "<wav>", "<out>").join(" ").replace(cfg.modelPath, relative(REPO_ROOT, cfg.modelPath)),
      voices: [EN, ES, HI].join(", "),
      freshRuns: FRESH_RUNS,
      warmRuns: WARM_RUNS,
    };

    const md: string[] = [
      "# Voice input benchmark (synthetic speech)",
      "",
      `Generated ${env.generated} by \`backend/scripts/voice-benchmark.ts\` (\`pnpm --filter @paws/core voice-bench\`). **Synthetic audio** from macOS \`say\` voices, not human speakers and not a microphone: these numbers describe how Whisper Base and the Spanish translator handle these voices on this machine, not real users. No human recordings were available for this run. The analysis is in [voice-input.md](voice-input.md#performance).`,
      "",
      "## Environment",
      "",
      "| | |",
      "|---|---|",
      `| Machine | ${env.machine} |`,
      `| OS | ${env.os} |`,
      `| whisper.cpp | ${env.whisperCpp} |`,
      `| ffmpeg | ${env.ffmpeg} |`,
      `| Model | ${env.model}, ${env.modelBytes.toLocaleString("en")} bytes, SHA-256 \`${env.modelSha256}\` |`,
      `| Translator | ${env.translator}; runs in-process (transformers.js + ONNX Runtime, CPU), greedy decoding |`,
      `| Settings | /voice's: ${env.threads} threads, ${env.gpu ? "GPU allowed" : "CPU only (-ng)"}; \`whisper-cli ${env.args}\` |`,
      `| Voices | ${env.voices} (latency clips; Hindi only for the refusal check); the conditions keep the 2026-11-25 voices |`,
      `| Repetitions | ${env.freshRuns} fresh processes and ${env.warmRuns} warm runs per clip |`,
      "| Page cache | not purged (needs sudo): the model file is likely in the OS cache after the first run |",
      "",
      "**Fresh** = one whisper-cli process per transcription, which is what /voice does (start, load the model, transcribe, exit); wall time from spawn to exit, without the ffmpeg conversion before it. **Warm** = the same file again in a process whose model is already loaded (whisper-cli with several `-f`), timed per file from its stream; it is what a persistent process would give, which /voice does not have. **RTF** = wall time / audio duration (below 1 is faster than real time). **Throughput** = audio seconds per processing second. **Values read** = whether the intent layer reads the spoken amount and tokens from the transcript, which is what the review card would show.",
      "",
      "## Latency, at /voice's settings",
      "",
      ...latencyTable(latency),
      "",
      `Model load time (whisper.cpp's own \`load time\`, per fresh process): mean ${mean(allLoads).toFixed(0)} ms, min ${Math.min(...allLoads).toFixed(0)}, max ${Math.max(...allLoads).toFixed(0)} ms over ${allLoads.length} processes; the very first process: ${allLoads[0]?.toFixed(0) ?? "?"} ms. Startup before the first file in a warm process (process start, model load, backend init): mean ${s1(mean(latency.map((r) => r.warmStartupMs)))} s.`,
      "",
      `Peak memory per fresh process (\`/usr/bin/time -l\`): maximum resident set size ${Math.min(...latency.map((r) => r.peakRssMb)).toFixed(0)}–${Math.max(...latency.map((r) => r.peakRssMb)).toFixed(0)} MB; peak memory footprint ${Math.min(...latency.map((r) => r.footprintMb)).toFixed(0)}–${Math.max(...latency.map((r) => r.footprintMb)).toFixed(0)} MB. Warm process (${WARM_RUNS + 1} files): ${Math.max(...latency.map((r) => r.warmPeakRssMb)).toFixed(0)} MB RSS at most. Model on disk: ${(model.size / 2 ** 20).toFixed(0)} MiB (${model.size.toLocaleString("en")} bytes).`,
      "",
      `Every warm run of a clip produced the same transcript as the other warm runs: ${latency.every((r) => r.warmSameText) ? "yes" : `no (${latency.filter((r) => !r.warmSameText).map((r) => r.id).join(", ")})`}.`,
      "",
      "## Accuracy by language",
      "",
      ...perLanguage(latency),
      "",
      "WER and CER are computed after lowercasing, NFC and removing punctuation. Numbers count as errors when Whisper writes them differently from the reference (\"0.01\" vs \"point zero one\").",
      "",
      "## Conditions (the English and Spanish items of 2026-11-25)",
      "",
      "One fresh process per item. The 2026-11-25 numbers were Whisper Small ([voice-benchmark.md](voice-benchmark.md)); these are Whisper Base, so they are not a before/after of the same model.",
      "",
      "| id | condition | detected (p) | WER | CER | wall s | transcript |",
      "|---|---|---|---|---|---|---|",
      ...conditions.map((r) => `| ${r.id} | ${r.condition} | ${r.detected}${r.p !== null ? ` (${r.p.toFixed(2)})` : ""}${r.expectedLang.split(",").includes(r.detected) ? "" : " ✗"} | ${pct(r.wer)} | ${pct(r.cer)} | ${s1(r.wallMs)} | ${cell(r.hyp)} |`),
      "",
      "## Spanish → English translation (measured apart from transcription)",
      "",
      `Translator load: ${translatorLoadMs.toFixed(0)} ms (first load in this process). Process memory: ${(rssBefore / 2 ** 20).toFixed(0)} MB before loading it, ${(rssLoaded / 2 ** 20).toFixed(0)} MB after, ${translatorPeakRssMb.toFixed(0)} MB peak for the whole benchmark process (which also holds the intent classifier). **Translation alone** = the reference Spanish text translated; **from speech** = Whisper Base's transcript translated, which is what /voice does. *Checked* = no problem from the value check (translate.ts); a problem means /voice would refuse to send it. *Values read* = whether the intent layer reads the spoken amount and tokens from the English.`,
      "",
      "| Clip | Translation alone: English | ms | WER vs reference English | Checked | Values read | Whisper transcript (detected) | From speech: English | ms | Checked | Values read | End to end s (fresh whisper + translation) |",
      "|---|---|---:|---:|---|---|---|---|---:|---|---|---:|",
      ...translation.map((r) => {
        const checked = (p: string[]) => (p.length ? `✗ ${cell(p.join(" / "))}` : "✓");
        const sp = r.speech;
        return `| ${r.id} | ${cell(r.text.english)} | ${r.text.ms.toFixed(0)} | ${pct(r.text.wer)} | ${checked(r.text.problems)} | ${cell(r.text.values)} | ${cell(r.transcript)} (${r.detected}${r.p !== null ? `, ${r.p.toFixed(2)}` : ""}) | ${sp ? cell(sp.english) : `refused: ${cell(r.refused ?? "")}`} | ${sp ? sp.ms.toFixed(0) : "-"} | ${sp ? checked(sp.problems) : "-"} | ${sp ? cell(sp.values) : "-"} | ${s1(r.endToEndMs)} |`;
      }),
      "",
      `Summary: translation alone checked ${translation.filter((r) => !r.text.problems.length).length}/${translation.length}, values read ${translation.filter((r) => r.text.values === "✓").length}/${translation.filter((r) => r.text.values !== "-").length}; from speech: refused by the language check ${translation.filter((r) => r.refused).length}/${translation.length}, checked ${translation.filter((r) => r.speech && !r.speech.problems.length).length}/${translation.length}, values read ${translation.filter((r) => r.speech?.values === "✓").length}/${translation.filter((r) => r.text.values !== "-").length}. Translation time: mean ${mean(translation.map((r) => r.text.ms)).toFixed(0)} ms (text), ${mean(translation.flatMap((r) => (r.speech ? [r.speech.ms] : []))).toFixed(0)} ms (transcripts).`,
      "",
      "## Hindi (out of scope): refused?",
      "",
      "| Clip | Detected (p) | Refused by /voice | Transcript |",
      "|---|---|---|---|",
      ...hindi.map((r) => `| ${r.id} | ${r.detected}${r.p !== null ? ` (${r.p.toFixed(2)})` : ""} | ${r.refused ? "yes" : "**no: it would be reviewed as English/Spanish**"} | ${cell(r.hyp)} |`),
      "",
      "## Sensitivity (NOT /voice's settings; not comparable with the tables above)",
      "",
      "The same clips and repetitions with one setting changed. These show what a configuration change would buy; /voice still runs CPU-only with 4 threads.",
      "",
      ...sensitivity.flatMap((s) => [
        `### ${s.config}`,
        "",
        `Backend reported by whisper.cpp: ${[...new Set(s.rows.map((r) => r.backend))].join(", ")}.`,
        "",
        "| Language | Clip | Audio s | Fresh s, mean (min–max) | Warm s, mean (min–max) | RTF fresh | RTF warm | WER | CER |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|",
        ...s.rows.map((r) => `| ${r.set} | ${r.id} | ${s1(r.audioMs)} | ${range(r.freshMs)} | ${range(r.warmMs)} | ${(mean(r.freshMs) / r.audioMs).toFixed(2)} | ${(mean(r.warmMs) / r.audioMs).toFixed(2)} | ${pct(r.wer)} | ${pct(r.cer)} |`),
        "",
      ]),
    ];
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${md.join("\n").trimEnd()}\n`);
    writeFileSync(out.replace(/\.md$/, ".json"), `${JSON.stringify({ environment: env, latency, conditions, translation, translator: { loadMs: translatorLoadMs, rssBeforeMb: rssBefore / 2 ** 20, rssLoadedMb: rssLoaded / 2 ** 20, processPeakRssMb: translatorPeakRssMb }, hindi, sensitivity }, null, 2)}\n`);
    log(`wrote ${relative(REPO_ROOT, out)} and .json`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
