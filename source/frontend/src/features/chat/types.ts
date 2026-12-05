/**
 * What the conversation shows: one entry per message, yours or Mittens'.
 *
 * Mittens' replies use the same kinds as the agent's response (`HarnessResponse` in
 * backend/src/schemas/harness.ts: answer, clarify, blocked, draft, schedule_form, error), plus
 * what the app agent adds around it (`AppTurn` in backend/src/pipeline/harness/app.ts: fixed notes,
 * contacts added from chat, values from earlier in the chat, the full-address setting);
 * fromAgent.ts turns one into the other.
 */
import type { CreatedPaymentRequest } from "@/features/actions/paymentRequest";
import type { PickedCard } from "@/lib/documents";
import type { CardMarks, ReviewCardData, ReviewStatus, SignableDraft } from "@/features/approval";
import type { ScheduleOwner, SchedulePrefill } from "@/features/schedules";
import type { SafetyLoosen } from "@/features/settings";
import type { DevTraceEntry } from "@/workers/devStages";
import type { SentMessage } from "@/lib/modelUse";

/** A soft problem found by code (e.g. "This is a new address"), shown word for word. */
export interface Issue {
  code: string;
  message: string;
}

/** Where a prepared transaction stands, as far as the card in the chat is concerned. */
export type DraftStatus = ReviewStatus;

export interface TxFormPrefill {
  op: "send" | "swap";
  recipient?: { label: "saved contact" | "ENS name" | "new address"; name: string | null; address: string } | null;
  amount: string | null;
  token?: string | null;
  fromToken?: string | null;
  toToken?: string | null;
  slippageBps?: number | null;
}

export interface TxFormOwner {
  walletId: string;
  from: string;
  /** Set when the form pays from an account other than the selected one ("Agent Account"). */
  name?: string;
}

/** The part of a Mittens reply that depends on its kind. */
export type MittensReply =
  | { kind: "answer"; text: string; /** A request is still waiting for an answer. */ reminder?: string }
  /** An attached invoice (spec document-attachments §9.3): Rust's display card, kept by the chat from the pick. */
  | { kind: "document"; text: string; docId: string; card: PickedCard | null; dismissed?: boolean }
  | { kind: "clarify"; text: string; /** Choices when the request was ambiguous (shown and sent verbatim as the prompt); empty for a plain question. */ options: string[] }
  | {
      kind: "blocked";
      text: string;
      /**
       * True when a security check stopped it (Prompt Guard, a refused request, plan / output / alignment
       * checks). False for an ordinary stop such as "Choose a wallet and account first" (a precheck).
       */
      security: boolean;
      /** Held as a possible recovery phrase: the user can send it anyway (only that check is skipped). */
      confirmable?: boolean;
    }
  | { kind: "error"; text: string; retryable: boolean; /** No AI balance and no own AI key: the reply offers both ways in. */ noFunds?: boolean; /** The AI balance exists but can't pay now (being settled, withdrawn, withheld): the reply links to it. */ heldBalance?: boolean }
  | {
      kind: "draft";
      text: string;
      review: ReviewCardData;
      status: DraftStatus;
      /**
       * What Sign signs: the agent's prepared transaction and the wallet it was prepared for. Null in demo replies.
       * `document`: the payment comes from an attached invoice; send.sign carries it so Rust checks the payee.
       */
      signable: { draft: SignableDraft; wallet: string; document?: DraftDocument } | null;
      /** A line under the card after Sign: what happened, or why it didn't. */
      note?: string;
      /** Block explorer link for a signed transaction. */
      explorerUrl?: string;
      /** Contact-from-chat, earlier-in-this-chat and address-book collision marks, and full addresses. */
      marks: CardMarks;
    }
  | {
      kind: "batch_draft";
      text: string;
      mode: "consecutive" | "batch" | "mixed";
      items: Array<{
        index: number;
        op: "send" | "swap";
        label: string;
        review: ReviewCardData;
        status: DraftStatus;
        signable: { draft: SignableDraft; wallet: string } | null;
        note?: string;
        explorerUrl?: string;
        marks: CardMarks;
      }>;
      schedules?: Array<{
        index: number;
        label: string;
        prefill: SchedulePrefill;
        owner: ScheduleOwner | null;
        scheduled?: { nextRunAt: number | null };
      }>;
      totalGasEth?: string;
      projectedSummary?: string;
    }
  | {
      kind: "schedule_form";
      text: string;
      /** What Mittens understood; the card's form starts from it (features/schedules formFromPrefill). */
      prefill: SchedulePrefill;
      /** The wallet and account the message was sent for; null for the demo accounts. */
      owner: ScheduleOwner | null;
      /** Set once it was scheduled (PIN approved): the first payment's time, if known. */
      scheduled?: { nextRunAt: number | null };
      /** The invoice it pays ("pay it on the due date"): create_schedule carries it so Rust checks the payee. */
      document?: DraftDocument;
    }
  | {
      kind: "schedule_action";
      text: string;
      action: "pause" | "resume" | "cancel" | "revoke";
      schedule?: {
        id: string;
        label: string | null;
        recipient: string;
        recipientName: string | null;
        amountEth: string;
        recurrence: string;
        startLocal: string;
        status: string;
      };
      candidates?: Array<{
        id: string;
        label: string | null;
        recipient: string;
        recipientName: string | null;
        amountEth: string;
        recurrence: string;
        startLocal: string;
        status: string;
      }>;
      selectedId?: string;
      outcome?: "confirmed" | "dismissed";
    }
  | {
      kind: "tx_form";
      text: string;
      /** Partial send/swap details extracted so far; missing fields are null so the user can fill the card or reply in chat. */
      prefill: TxFormPrefill;
      missing: string[];
      owner: TxFormOwner | null;
    }
  | {
      kind: "pool_deposit";
      text: string;
      prefill: {
        wallet: string;
        fromStealth: string;
        amountEth: string | null;
        amountWei: string | null;
        stealthBalanceWei: string;
        minimumDepositWei: string;
      };
    }
  | {
      kind: "pool_withdraw";
      text: string;
      prefill: {
        wallet: string;
        txHash: string | null;
        amountEth: string | null;
        amountWei: string | null;
      };
    }
  | {
      kind: "payment_link";
      text: string;
      request: {
        recipient: string;
        accountName: string;
        amount: string;
        chainId: number;
        network: string;
        asset: string;
      };
      owner: TxFormOwner | null;
      /** Set once the user signs & creates the v2 payment link + one-time code. */
      created?: CreatedPaymentRequest;
    }
  | {
      kind: "gift_form";
      text: string;
      request: { amount: string | null; protect: boolean };
      owner: TxFormOwner | null;
      created?: CreatedGiftDraft;
    };

export interface CreatedGiftDraft {
  amount: string;
  hash: string;
  explorerUrl: string;
  protected: boolean;
  clearsInSeconds: number;
  shareError?: string;
}

/** What every Mittens reply can carry, whatever its kind. */
interface ReplyExtras {
  /** Soft problems, shown word for word under the reply. */
  warnings: Issue[];
  /** Checks that couldn't run (e.g. a local model isn't installed), so the reply went unchecked. */
  unchecked: string[];
  /** Made up by the UI-only build, not by the agent. */
  demo: boolean;
  /** Fixed lines from the app (e.g. "Saved: amounts in INR.", a contact saved from chat). Never model text. */
  notes: string[];
  /** Who answered (and what the zkAPI note paid), or that no model was asked: lib/modelUse.ts. Never model text. */
  answeredBy?: string;
  /** The masked messages this turn's model requests carried out of the computer ("What left this device"). */
  sentToModel?: SentMessage[];
  /** DEV ONLY: the agent's steps for this reply, with each one's input and output. TODO(frontend): remove. */
  devTrace?: DevTraceEntry[];
}

/** A whole Mittens reply, before it gets its place in the conversation. */
export type MittensContent = ReplyExtras & MittensReply;

export type MittensMessage = { id: string; role: "mittens" } & MittensContent;

/** Where a contact card stands. It leaves "pending" once; "saving" waits for the agent's answer. */
export type ContactCardStatus = "pending" | "saving" | "saved" | "refused" | "dismissed";

/**
 * A contact from chat waiting for your approval (goal contact-approval). Nothing is saved until you
 * press Save; the agent then checks everything again. The address is the agent's, checksummed; the
 * name can be edited. `line` is the agent's fixed answer after Save.
 */
export interface ContactCardEntry {
  id: string;
  role: "contact";
  /** The agent's card id (confirmContact / dismissContact). */
  cardId: string;
  name: string;
  address: string;
  /** A soft warning (a saved contact with a name that is easy to mix up). Save stays allowed. */
  warning: string | null;
  status: ContactCardStatus;
  line: string | null;
}

/** A safety warning made less strict from chat, waiting for Confirm. Nothing changes before it; the agent checks again. */
export interface SafetyCardEntry {
  id: string;
  role: "safety";
  /** The agent's card id (confirmSafety / dismissSafety). */
  cardId: string;
  /** What each option saves, checked by code (SG-10). */
  changes: SafetyLoosen[];
  /** Their labels, written by code from the values, e.g. "Warn on sends above: 0.005 → 0.05 ETH". Several → you pick one. */
  options: string[];
  status: ContactCardStatus;
  line: string | null;
}

/** A price alert to create, delete or move (goal 261130-price-alerts), waiting for Confirm. The agent checks again, then Rust. */
export interface AlertCardEntry {
  id: string;
  role: "alert";
  /** The agent's card id (confirmAlert / dismissAlert). */
  cardId: string;
  /** The agent's fixed text, e.g. "Alert when ETH below $1,500". */
  label: string;
  status: ContactCardStatus;
  line: string | null;
}

/** A followed/unlisted token list update from chat, waiting for Confirm. */
export interface TokenCardEntry {
  id: string;
  role: "token";
  cardId: string;
  label: string;
  status: ContactCardStatus;
  line: string | null;
}

/**
 * A spending-limit change from chat, waiting for the PIN. The PIN is entered in a dialog and goes
 * straight to Rust; it is never kept here. `line` is the result after saving.
 */
export interface LimitCardEntry {
  id: string;
  role: "limit";
  cardId: string;
  wallet: string;
  fromEth: string;
  toEth: string;
  toWei: string;
  bigRaise: boolean;
  status: "pending" | "saved" | "dismissed";
  line: string | null;
}

export type ChatMessage =
  /** `sentAt`: when you sent it (Unix ms), shown next to its copy button. */
  | { id: string; role: "user"; text: string; sentAt: number }
  | MittensMessage
  /** A fixed line on its own, e.g. a setting saved after its reply was already shown. */
  | { id: string; role: "note"; text: string }
  /** DEV ONLY: partial steps captured when the user paused an in-flight turn (no reply output). */
  | { id: string; role: "paused_trace"; devTrace: DevTraceEntry[] }
  | ContactCardEntry
  | SafetyCardEntry
  | AlertCardEntry
  | TokenCardEntry
  | LimitCardEntry;

/** The invoice a draft pays (spec document-attachments §2.2.10, §9.5): its session, id and Rust's key. */
export interface DraftDocument {
  sessionId: string;
  docId: string;
  docKey: string;
}
