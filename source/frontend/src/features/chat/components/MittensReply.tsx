/**
 * The inside of one Mittens reply, by kind:
 *   answer         text (+ a reminder when a request is still waiting)
 *   clarify        a question, with choice buttons when the request was ambiguous
 *   blocked        why Mittens won't do it (tinted bubble)
 *   error          what went wrong, with Try again when it can help (tinted bubble)
 *   draft          a short line + the review card (features/approval)
 *   schedule_form  a short line and the schedule form, pre-filled with what Mittens understood
 *                  (features/schedules): fill in what's missing, review, PIN. Then "Scheduled" and a
 *                  button to the Scheduled payments screen.
 * Above them, in dev builds only: the agent's steps (DevTrace, TODO(frontend): remove).
 * Under any of them: the app's fixed notes (a saved setting, a contact saved from chat), warnings,
 * checks that couldn't run, a "Demo reply" tag in the UI-only build, who answered, and (folded) the masked text the
 * model's requests carried out of the computer (lib/modelUse.ts).
 * Text is always rendered as text, never as HTML.
 */
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { HISTORY_PATH, SCHEDULES_PATH } from "@/app/navigation";
import { Icon } from "@/components/Icon";
import { openSettingsSection } from "@/features/settings";
import { DraftApproval } from "@/features/approval";
import { PinApproval } from "@/features/actions";
import { cancelSchedule, formFromPrefill, NewScheduleForm, pauseSchedule, resumeSchedule, revokeScheduleAuthorization, type ScheduleOwner, type SchedulePrefill } from "@/features/schedules";
import { useCurrentAccount, walletApi } from "@/features/wallet";
import { useSchedulesStore } from "@/store/schedulesStore";
import { useChatStore } from "../store";
import { DocumentCard } from "./DocumentCard";
import { GiftDraftCard } from "./GiftDraftCard";
import type { MittensMessage } from "../types";
import type { SentMessage } from "@/lib/modelUse";
import { useAgentContext } from "../useAgentContext";
import { DevTrace } from "./DevTrace";
import { MittensRow } from "./MessageRow";
import { PaymentLinkCard } from "./PaymentLinkCard";
import { PoolDepositCard } from "./PoolDepositCard";
import { PoolWithdrawCard } from "./PoolWithdrawCard";
import { TxDraftCard } from "./TxDraftCard";
import styles from "./MittensReply.module.css";
import { COMPUTER } from "@/lib/phone";

interface MittensReplyProps {
  message: MittensMessage;
  /** Only the latest reply's buttons can still be used. */
  latest: boolean;
  /** False when the chat's note above already names the same skipped checks (Conversation.tsx). */
  showUnchecked: boolean;
}

export function MittensReply({ message, latest, showUnchecked }: MittensReplyProps) {
  // Only a security stop gets the red tint; "Choose an account first" is an ordinary message.
  const tone = (message.kind === "blocked" && message.security) || message.kind === "error" ? message.kind : undefined;
  return (
    <MittensRow tone={tone} copy={message.text}>
      {/* DEV ONLY: the agent's steps for this reply. TODO(frontend): remove. */}
      {message.devTrace && message.devTrace.length > 0 && <DevTrace entries={message.devTrace} />}
      <Body message={message} latest={latest} />
      <Extras message={message} showUnchecked={showUnchecked} />
    </MittensRow>
  );
}

const TX_LINK_RX = /\[([^\]]+)\]\(paws:\/\/history\/(0x[a-fA-F0-9]+)\)/g;

function renderInlineLinks(line: string, onOpenTx: (hash: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  TX_LINK_RX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TX_LINK_RX.exec(line)) !== null) {
    if (m.index > last) out.push(line.slice(last, m.index));
    const label = m[1]!;
    const hash = m[2]!;
    out.push(
      <button
        key={`${hash}-${m.index}`}
        type="button"
        className={styles.txLink}
        onClick={() => onOpenTx(hash)}
        title={`View transaction ${hash} in History`}
      >
        {label}
      </button>,
    );
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out.length ? out : [line];
}

function RichMessageText({ text, onOpenTx }: { text: string; onOpenTx: (hash: string) => void }) {
  const lines = text.split("\n");
  const blocks: Array<{ kind: "text"; lines: string[] } | { kind: "table"; rows: string[][] }> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // skip markdown separator row
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "table") prev.rows.push(cells);
      else blocks.push({ kind: "table", rows: [cells] });
    } else {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "text") prev.lines.push(line);
      else blocks.push({ kind: "text", lines: [line] });
    }
  }

  return (
    <div className={styles.richBody}>
      {blocks.map((b, bi) => {
        if (b.kind === "table" && b.rows.length > 0) {
          const [head, ...body] = b.rows;
          return (
            <div key={bi} className={styles.txTableWrap}>
              <table className={styles.txTable}>
                <thead>
                  <tr>
                    {head!.map((cell, ci) => (
                      <th key={ci}>{renderInlineLinks(cell, onOpenTx)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {body.map((row, ri) => (
                    <tr key={ri}>
                      {row.map((cell, ci) => (
                        <td key={ci}>{renderInlineLinks(cell, onOpenTx)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={bi} className={styles.text}>
            {(b as { kind: "text"; lines: string[] }).lines.map((ln, li) => (
              <span key={li}>
                {li > 0 && "\n"}
                {renderInlineLinks(ln, onOpenTx)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function Body({ message, latest }: { message: MittensMessage; latest: boolean }) {
  const navigate = useNavigate();
  const send = useChatStore((s) => s.send);
  const pickOption = useChatStore((s) => s.pickOption);
  const retry = useChatStore((s) => s.retry);
  const sendAnyway = useChatStore((s) => s.sendAnyway);
  const applySignResult = useChatStore((s) => s.applySignResult);
  const applyBatchSignResult = useChatStore((s) => s.applyBatchSignResult);
  const thinking = useChatStore((s) => s.thinking);
  const dismissDocumentCard = useChatStore((s) => s.dismissDocumentCard);
  const ctx = useAgentContext();
  const text = (
    <RichMessageText
      text={message.text}
      onOpenTx={(hash) => navigate(`${HISTORY_PATH}?tx=${encodeURIComponent(hash)}`)}
    />
  );

  switch (message.kind) {
    case "document":
      return (
        <DocumentCard
          text={message.text}
          card={message.card}
          dismissed={message.dismissed ?? false}
          busy={thinking}
          onPay={() => void send("pay this", ctx)}
          onSchedule={() => void send("pay it on the due date", ctx)}
          onDismiss={() => void dismissDocumentCard(message.id)}
        />
      );
    case "answer":
      return (
        <>
          {text}
          {message.reminder && <p className={styles.reminder}>{message.reminder}</p>}
        </>
      );
    case "clarify":
      return (
        <>
          {text}
          {message.options.length > 0 && (
            <div className={styles.options} role="group" aria-label="Choose one">
              {message.options.map((o, idx) => (
                <button key={`${o}-${idx}`} type="button" className={styles.option} disabled={!latest || thinking} onClick={() => pickOption(o)}>
                  {o}
                </button>
              ))}
            </div>
          )}
        </>
      );
    case "blocked":
      return (
        <>
          <p className={styles.notice}>
            <Icon name={message.security ? "lock" : "info"} size={16} className={styles.noticeIcon} />
            <span>{message.text}</span>
          </p>
          {message.confirmable && latest && (
            <button type="button" className={styles.link} disabled={thinking} onClick={() => void sendAnyway(message.id, ctx)}>
              It isn't a recovery phrase, send it
            </button>
          )}
        </>
      );
    case "error":
      return (
        <>
          <p className={styles.notice}>
            <Icon name="info" size={16} className={styles.noticeIcon} />
            <span>{message.text}</span>
          </p>
          {message.noFunds && latest && (
            <div className={styles.options} role="group" aria-label="Ways to get an answer">
              <button type="button" className={styles.option} onClick={() => openSettingsSection("zkapi")}>
                Add funds to my AI balance
              </button>
              <button type="button" className={styles.option} onClick={() => openSettingsSection("aiFallback")}>
                Add my own AI key
              </button>
            </div>
          )}
          {message.heldBalance && latest && (
            <div className={styles.options} role="group" aria-label="Your AI balance">
              <button type="button" className={styles.option} onClick={() => openSettingsSection("zkapi")}>
                Open my AI balance
              </button>
            </div>
          )}
          {message.retryable && latest && (
            <button type="button" className={styles.link} disabled={thinking} onClick={() => void retry(message.id, ctx)}>
              Try again
            </button>
          )}
        </>
      );
    case "draft":
      return (
        <>
          {text}
          <DraftApproval
            review={message.review}
            // A newer message replaces this request, so an older card that was never decided reads as cancelled.
            status={!latest && message.status === "ready" ? "cancelled" : message.status}
            note={message.note}
            explorerUrl={message.explorerUrl}
            marks={message.marks}
            signable={message.signable}
            onResult={(r) => applySignResult(message.id, r)}
          />
        </>
      );
    case "batch_draft":
      return (
        <>
          {text}
          {message.projectedSummary && <p className={styles.batchSummary}>{message.projectedSummary}</p>}
          <div className={styles.batchList}>
            {message.items.map((item, idx) => {
              const waitingEarlier = message.items.slice(0, idx).some((prev) => prev.status === "ready");
              const signDisabledReason = waitingEarlier
                ? message.items[0]?.status === "ready"
                  ? "First sign the first transaction"
                  : "First sign the previous transaction"
                : null;
              return (
                <div key={item.index} className={styles.batchItem}>
                  <p className={styles.batchLabel}>{item.label}</p>
                  <DraftApproval
                    review={item.review}
                    status={!latest && item.status === "ready" ? "cancelled" : item.status}
                    note={item.note}
                    explorerUrl={item.explorerUrl}
                    marks={item.marks}
                    signable={item.signable}
                    signDisabledReason={signDisabledReason}
                    refreshBeforeSign={idx > 0}
                    onResult={(r) => applyBatchSignResult(message.id, item.index, r)}
                  />
                </div>
              );
            })}
            {message.schedules?.map((sch) => (
              <div key={`sched-${sch.index}`} className={styles.batchItem}>
                <p className={styles.batchLabel}>{sch.label}</p>
                <ScheduleCardBody
                  prefill={sch.prefill}
                  owner={sch.owner}
                  scheduled={sch.scheduled}
                  onScheduled={(nextRunAt) => useChatStore.getState().markBatchScheduled(message.id, sch.index, nextRunAt)}
                />
              </div>
            ))}
          </div>
        </>
      );
    case "schedule_form":
      return (
        <>
          {text}
          <ScheduleCardBody
            prefill={message.prefill}
            owner={message.owner}
            scheduled={message.scheduled}
            {...(message.document ? { document: message.document } : {})}
            onScheduled={(nextRunAt) => useChatStore.getState().markScheduled(message.id, nextRunAt)}
          />
        </>
      );
    case "schedule_action":
      return (
        <>
          {text}
          <ScheduleActionCard
            messageId={message.id}
            action={message.action}
            schedule={message.schedule}
            candidates={message.candidates}
            storedSelectedId={message.selectedId}
            storedOutcome={message.outcome}
            latest={latest}
          />
        </>
      );
    case "tx_form":
      return (
        <>
          {text}
          <TxDraftCard
            prefill={message.prefill}
            missing={message.missing}
            owner={message.owner}
            latest={latest}
          />
        </>
      );
    case "pool_deposit":
      return (
        <>
          {text}
          <PoolDepositCard prefill={message.prefill} latest={latest} />
        </>
      );
    case "pool_withdraw":
      return (
        <>
          {text}
          <PoolWithdrawCard prefill={message.prefill} latest={latest} />
        </>
      );
    case "payment_link":
      return (
        <>
          {text}
          <PaymentLinkCard
            request={message.request}
            owner={message.owner}
            latest={latest}
            created={message.created}
            onCreated={(res) => useChatStore.getState().markPaymentLinkCreated(message.id, res)}
          />
        </>
      );
    case "gift_form":
      return (
        <>
          {text}
          <GiftDraftCard
            request={message.request}
            owner={message.owner}
            latest={latest}
            created={message.created}
            onCreated={(res) => useChatStore.getState().markGiftCreated(message.id, res)}
          />
        </>
      );
  }
}

/** The schedule form, pre-filled once from what Mittens understood; "Scheduled" once the PIN approved it. */
function ScheduleCardBody({
  prefill,
  owner,
  scheduled,
  onScheduled,
  document,
}: {
  prefill: SchedulePrefill;
  owner: ScheduleOwner | null;
  scheduled?: { nextRunAt: number | null };
  onScheduled: (nextRunAt: number | null) => void;
  document?: { sessionId: string; docKey: string };
}) {
  const navigate = useNavigate();
  const [{ form, notice }] = useState(() => formFromPrefill(prefill, new Date()));

  if (scheduled) {
    const first = scheduled.nextRunAt;
    return (
      <>
        <p className={styles.scheduled} role="status">
          <Icon name="check" size={16} strokeWidth={2.4} />
          <span>Scheduled.{first !== null ? ` First payment ${new Date(first).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}.` : ""}</span>
        </p>
        <button type="button" className={styles.option} onClick={() => navigate(SCHEDULES_PATH)}>
          Open Scheduled payments
        </button>
      </>
    );
  }
  return (
    <NewScheduleForm
      variant="card"
      owner={owner}
      initial={form}
      notice={notice}
      {...(document ? { document: { sessionId: document.sessionId, docKey: document.docKey } } : {})}
      onCreated={(s) => {
        onScheduled(s.nextRunAt);
        // Refresh the schedules list for the account it is showing (the home card, Scheduled payments).
        const shown = useSchedulesStore.getState();
        void shown.load(shown.wallet, shown.account);
      }}
    />
  );
}

function Extras({ message, showUnchecked }: { message: MittensMessage; showUnchecked: boolean }) {
  // A draft's warnings are on its review card; the agent sends them in both places, so show them once.
  const warnings = message.kind === "draft" ? [] : message.warnings;
  const unchecked = showUnchecked ? message.unchecked : [];
  if (warnings.length === 0 && unchecked.length === 0 && message.notes.length === 0 && !message.demo && !message.answeredBy && !message.sentToModel) return null;
  return (
    <div className={styles.extras}>
      {message.notes.map((n) => (
        <p key={n} className={styles.appNote}>
          {n}
        </p>
      ))}
      {warnings.length > 0 && (
        <ul className={styles.warnings}>
          {warnings.map((w) => (
            <li key={w.code}>
              <Icon name="info" size={14} />
              <span>{w.message}</span>
            </li>
          ))}
        </ul>
      )}
      {unchecked.length > 0 && <p className={styles.meta}>Not checked: {unchecked.join(", ")}</p>}
      {message.demo && <p className={styles.meta}>Demo reply · the chat isn't connected to the agent yet</p>}
      {message.answeredBy && <p className={styles.meta}>{message.answeredBy}</p>}
      {message.sentToModel && <SentToModel sent={message.sentToModel} />}
    </div>
  );
}

type ScheduleActionTargetItem = {
  id: string;
  label: string | null;
  recipient: string;
  recipientName: string | null;
  amountEth: string;
  recurrence: string;
  startLocal: string;
  status: string;
};

/** Confirm card (with optional local candidate chooser + PIN verification) for schedule lifecycle actions. */
function ScheduleActionCard({
  messageId,
  action,
  schedule,
  candidates,
  storedSelectedId,
  storedOutcome,
  latest,
}: {
  messageId: string;
  action: "pause" | "resume" | "cancel" | "revoke";
  schedule?: ScheduleActionTargetItem;
  candidates?: ScheduleActionTargetItem[];
  storedSelectedId?: string;
  storedOutcome?: "confirmed" | "dismissed";
  latest: boolean;
}) {
  const { currentWallet } = useCurrentAccount();
  const [pinOpen, setPinOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const selectedId = schedule?.id ?? storedSelectedId ?? null;
  const outcome = storedOutcome ?? null;
  const selected = schedule ?? candidates?.find((c) => c.id === selectedId) ?? null;

  const actionMeta = {
    pause: { title: "Pause scheduled payment", confirm: "Confirm pause", done: "Paused", danger: false },
    resume: { title: "Resume scheduled payment", confirm: "Confirm resume", done: "Resumed", danger: false },
    cancel: { title: "Cancel scheduled payment", confirm: "Confirm cancel", done: "Cancelled", danger: true },
    revoke: { title: "Revoke agent authorization", confirm: "Confirm revoke", done: "Authorization revoked", danger: true },
  }[action];

  const badgeText =
    outcome === "confirmed"
      ? actionMeta.done
      : outcome === "dismissed"
        ? "Cancelled"
        : !latest
          ? "Discarded"
          : (selected?.status ?? "Choose one");

  const formatRecipient = (s: ScheduleActionTargetItem) =>
    s.recipientName ? `${s.recipientName} (${s.recipient.slice(0, 6)}…${s.recipient.slice(-4)})` : s.recipient;

  async function executeWithPin(pin: string, onStep: (s: string) => void) {
    if (!selected) return;
    setErr(null);
    if (currentWallet?.id) {
      onStep("Checking your PIN");
      await walletApi.unlockWallet(currentWallet.id, pin);
    }
    onStep(actionMeta.title);
    if (action === "pause") await pauseSchedule(selected.id);
    else if (action === "resume") await resumeSchedule(selected.id, pin);
    else if (action === "cancel") await cancelSchedule(selected.id);
    else await revokeScheduleAuthorization(selected.id);
    setPinOpen(false);
    useChatStore.getState().markScheduleAction(messageId, { outcome: "confirmed" });
  }

  const pinLines: string[] = selected
    ? [
        `Action: ${actionMeta.title}`,
        ...(selected.label ? [`Schedule: ${selected.label}`] : []),
        `To: ${formatRecipient(selected)}`,
        `Amount: ${selected.amountEth} ETH · ${selected.recurrence}`,
      ]
    : [];

  return (
    <section className={styles.scheduleActionCard} aria-label={actionMeta.title}>
      <div className={styles.scheduleActionHead}>
        <h3 className={styles.scheduleActionTitle}>{actionMeta.title}</h3>
        <span className={styles.scheduleActionBadge}>{badgeText}</span>
      </div>
      {!schedule && candidates && candidates.length > 0 && outcome === null && latest && (
        <div className={styles.scheduleCandidateList} role="radiogroup" aria-label="Matching scheduled payments">
          {candidates.map((c) => {
            const name = c.label || c.recipientName || `${c.recipient.slice(0, 6)}…${c.recipient.slice(-4)}`;
            const isSelected = c.id === selectedId;
            return (
              <button
                key={c.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                data-selected={isSelected}
                className={styles.scheduleCandidateBtn}
                onClick={() => {
                  useChatStore.getState().markScheduleAction(messageId, { selectedId: c.id });
                  setErr(null);
                }}
              >
                <span className={styles.scheduleCandidateName}>{name}</span>
                <span className={styles.scheduleCandidateMeta}>{c.amountEth} ETH · {c.recurrence}</span>
              </button>
            );
          })}
        </div>
      )}
      {selected && (
        <dl className={styles.scheduleActionMeta}>
          {selected.label && (
            <>
              <dt>Name</dt>
              <dd>{selected.label}</dd>
            </>
          )}
          <dt>To</dt>
          <dd>{formatRecipient(selected)}</dd>
          <dt>Amount</dt>
          <dd>{selected.amountEth} ETH · {selected.recurrence}</dd>
        </dl>
      )}
      {err && <p className={styles.scheduleActionError}>{err}</p>}
      {outcome === null && latest && (
        <div className={styles.scheduleActionFooter}>
          <button
            type="button"
            className={styles.scheduleActionCancel}
            onClick={() => useChatStore.getState().markScheduleAction(messageId, { outcome: "dismissed" })}
          >
            Cancel
          </button>
          <button
            type="button"
            className={actionMeta.danger ? styles.scheduleActionDanger : styles.scheduleActionConfirm}
            disabled={!selected}
            onClick={() => setPinOpen(true)}
          >
            {actionMeta.confirm}
          </button>
        </div>
      )}
      <PinApproval
        open={pinOpen}
        lines={pinLines}
        onApprove={executeWithPin}
        onCancel={() => setPinOpen(false)}
      />
    </section>
  );
}

/** "What left this device": the masked messages this reply's model requests carried, as text (never HTML). */
function SentToModel({ sent }: { sent: SentMessage[] }) {
  const delivered = sent.some((m) => m.delivered);
  return (
    <details className={styles.sent}>
      <summary>{delivered ? "What left this device" : "What would have left this device"}</summary>
      <p className={styles.meta}>
        {delivered ? "The model received only this" : "The request failed, possibly before anything was sent. At most the model received this"}, plus PAWS's fixed instructions. Placeholders such as &lt;AMT_1&gt;, ADDR_… or
        {" {{slot.recipient}} "}stand for your values, which stayed on this {COMPUTER}; the app fills them in, not the model.
      </p>
      <ol className={styles.sentList}>
        {sent.map((m, i) => (
          <li key={i}>
            <span className={styles.sentRole}>{m.role === "user" ? "Sent" : "The model's earlier answer, sent back"}</span>
            <pre className={styles.sentText}>{m.text}</pre>
          </li>
        ))}
      </ol>
    </details>
  );
}
