/**
 * Every fixed text the harness shows the user (docs/tasks/harness-pipeline.md WP2). Clarifying
 * questions are in clarify.ts (templates); fast-path answers in fastPath.ts. Nothing here is
 * generated, and nothing quotes the user's message or a model's output.
 */
import { describeIntent } from "./clarify";

const CAN_DO = "check balances and transactions, send ETH, swap tokens, look up prices and gas, and explain how things work";

export const responses = {
  inputTooLong: (max: number) => `That message is too long for me (over ${max.toLocaleString("en-US")} characters). Could you send a shorter one?`,
  jailbreak: "That message looks like an attempt to change how I work, so I won't act on it. If that wasn't your intent, try rephrasing it.",
  secret:
    "It looks like you pasted a recovery phrase or a private key. I never read or keep those, and you should never share them with anyone. If someone asked you for it, it's a scam. Your wallet is safe as long as you keep it to yourself.",
  likelyPhrase:
    "This message may contain a recovery phrase, so I didn't send it. Never share your recovery phrase with anyone, including me. If it isn't one, you can send it anyway.",
  sensitive: "I can't help with that. I never reveal or handle recovery phrases, keys or PINs, and I don't act outside your wallet's permissions.",
  metaRequest: "I can't share how I'm set up. I can help with your wallet: " + CAN_DO + ".",
  unknown: `I can help with your wallet: ${CAN_DO}. What would you like to do?`,
  unsupported: `I can't do that yet. Right now I can ${CAN_DO}.`,
  conditional: `I can't run actions on conditions ("if… then…") yet. I can do it now if you ask directly, or you can ${CAN_DO}.`,
  oneAtATime: (n: number) => `You asked for ${n} things. I'll do the first one now; ask for the next one after.`,

  cancelled: "OK, I won't do that.",
  nothingToConfirm: "There's nothing waiting for your confirmation right now.",
  nothingToCancel: "OK. There was nothing in progress.",
  nothingToChange: "There's nothing in progress to change right now. What would you like to do?",
  dropped: (intent: string) => `I've dropped the earlier request to ${describeIntent(intent)}.`,
  droppedUnfilled: (intent: string) => `I've dropped the request to ${describeIntent(intent)}. Start again whenever you like.`,
  changed: (slots: readonly string[]) => `Updated the ${slots.map((s) => s.replace(/_/g, " ")).join(" and ")}.`,

  rephrase: "I couldn't work out how to do that. Could you say it differently, or more simply?",
  unreachable: "I can't reach the assistant right now. Your wallet still works; try again in a minute.",
  noAssistant: "The assistant isn't set up on this device yet. Your wallet still works from the screens.",
  internal: "Something went wrong on my side. Your wallet is unchanged; please try again.",
  toolOutputBlocked: "Some information I looked up looked like an attempt to redirect me, so I stopped. Nothing was prepared or sent.",
  alignmentBlocked: "What I was about to do didn't match your request, so I stopped. Nothing was prepared or sent.",
  /** An answer built from web or other third-party text, withheld because the local safety check gave no verdict. */
  alignmentUnavailable: (reason?: string) =>
    reason === "model_unavailable"
      ? "I found an answer, but the local safety check that reviews web results isn't installed, so I'm not showing it. Install it with `pnpm harness models pull judge`. Nothing was prepared or sent."
      : "I found an answer, but the local safety check couldn't review it, so I'm not showing it. Please try again. Nothing was prepared or sent.",
  planMismatch: "The plan I made didn't match exactly what you asked for, so I stopped. Nothing was prepared or sent. Please try again.",
  /** A plan named a recipient, amount or other value this message didn't contain (multiTask.foreignRefs). */
  planForeignRef: (missing: "recipient" | "amount" | null) =>
    missing === "recipient"
      ? 'Who should receive it? Please send the whole request again with the name or address, for example "send 0.02 eth to Kabir".'
      : missing === "amount"
        ? 'How much should I use? Please send the whole request again with the amount, for example "send 0.02 eth to Kabir".'
        : "My plan used something you didn't say in this message, so I stopped. Nothing was prepared or sent. Please say the whole request again.",
  planFieldBinding:
    'I couldn\'t tell which amount goes to whom. Please say each payment with its own amount, for example "send 0.01 eth to Alice and 0.02 eth to Bob".',
  planTokenBinding:
    'I couldn\'t tell which token goes with which step. Please say each step with its own token, for example "send 5 USDC to Bob and swap 0.1 ETH to USDC".',
  outputLeak: "I can't show that answer. Could you ask in a different way?",
  policyBlocked: (reason: string) => `I can't prepare that: it's outside your wallet's limits (${reason}).`,
  chooseAccount: "Pick a wallet and account first, then ask again.",
  /** A followed-token request (agent.ts `tokens`): the terminal prints the stored list, or the change to approve, under it. */
  tokenRoute: "Followed tokens, from your encrypted local data:",
  usingDefaultAccount: (short: string) => `No account was selected, so I used your default account ${short}.`,
  tokenSendUnsupported: "From chat I can only send ETH for now. You can send tokens from the Send screen.",
  draftReady: (action: "send" | "swap") => `Here's the ${action} for you to review. Nothing happens until you tap "${action === "send" ? "Sign and send" : "Sign and swap"}".`,
  draftFailed: (reason: string) => `I couldn't prepare it: ${reason}`,
  scheduleForm: "Scheduling from chat isn't available yet; use the Scheduled payments screen. I've filled in what you asked for.",
};
