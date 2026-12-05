import type { ReactNode } from "react";
import { Panel } from "@/components/Panel";
import type { BalanceChange, QuickAction, TokenHolding } from "@/features/wallet";
import type { RealContext } from "../api";
import { BuyFlow } from "./BuyFlow";
import { PayRequestFlow } from "./PayRequestFlow";
import { ReceiveScreen } from "./ReceiveScreen";
import { SendFlow } from "./SendFlow";
import { SwapFlow } from "./SwapFlow";
import styles from "./actions.module.css";

const labels: Record<QuickAction, string> = { buy: "Buy", swap: "Swap", send: "Send", receive: "Receive", pay: "Pay a request", gift: "Gift" };

interface ActionPanelProps {
  action: QuickAction;
  tokens: TokenHolding[];
  /** Selected account's address (sending account; Receive). */
  address: string;
  /** Real wallet (desktop app): Send / Swap / Receive / Gift use the backend. Unset: demo flows. */
  real?: RealContext;
  onApply: (changes: BalanceChange[]) => void;
  onClose: () => void;
  /** Pay a request: a code a paws:// link delivered (checked by the pay screen). */
  incoming?: { code: string; key: string } | null;
  /** Send's "Pay a request instead" link: switch this panel to the pay-request flow. */
  onPayRequest?: () => void;
  /** Send: recipient to start with (typed into the To field; the user still reviews it). */
  sendTo?: string;
  /** Feature panel slot (GiftFlow) passed from HomePage so `features/actions` keeps one-way dependencies. */
  children?: ReactNode;
}

/** Takes the wallet column's place while Buy / Swap / Send / Receive / Pay / Gift is open. */
export function ActionPanel({ action, tokens, address, real, onApply, onClose, incoming = null, onPayRequest, sendTo, children }: ActionPanelProps) {
  return (
    <Panel variant="warm" className={styles.panel} aria-label={labels[action]}>
      {action === "buy" && <BuyFlow onApply={onApply} onClose={onClose} />}
      {action === "swap" && <SwapFlow tokens={tokens} from={address} real={real} onApply={onApply} onClose={onClose} />}
      {action === "send" && <SendFlow tokens={tokens} from={address} real={real} onApply={onApply} onClose={onClose} onPayRequest={onPayRequest} initialTo={sendTo} />}
      {action === "receive" && <ReceiveScreen address={address} walletId={real?.walletId} real={Boolean(real)} onClose={onClose} />}
      {action === "pay" && <PayRequestFlow from={address} real={real} incoming={incoming} onClose={onClose} />}
      {action === "gift" && children}
    </Panel>
  );
}
