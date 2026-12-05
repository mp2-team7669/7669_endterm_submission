import type { ReactNode } from "react";
import { Panel } from "@/components/Panel";
import { SegmentedTabs } from "@/components/SegmentedTabs";
import { useWalletUiStore, type AssetTab } from "@/store/walletUiStore";
import type { MockNft, TokenHolding } from "../mockData";
import { BalanceSummary } from "./BalanceSummary";
import { NftGrid } from "./NftGrid";
import { QuickActions, type QuickAction } from "./QuickActions";
import { TokenList, type TotalPnl } from "./TokenList";
import styles from "./WalletOverview.module.css";

const tabs: { value: AssetTab; label: string }[] = [
  { value: "tokens", label: "Tokens" },
  { value: "nfts", label: "NFTs" },
];

export interface WalletBalance {
  eth: string;
  usd: number;
  currency?: string;
  change24hPct: number;
  /** False for real wallets: no price source yet, so the USD line shows a note instead. */
  usdKnown?: boolean;
  /** Real wallets: balances are loading or couldn't be read. */
  status?: string | null;
}

interface WalletOverviewProps {
  balance: WalletBalance;
  tokens: TokenHolding[];
  nfts: MockNft[];
  onAction: (action: QuickAction) => void;
  /**
   * Narrow layout used while the side menu is open (Figma): 2×2 action tiles, no USD column,
   * no 24h change and no footer.
   */
  compact?: boolean;
  /** Rendered under the token list (the home page puts scheduled payments here). Hidden on the NFTs tab. */
  footer?: ReactNode;
  /** Real wallets: unrealized P&L per symbol for the token list. */
  tokenPnl?: Record<string, { text: string; pct: number | null; estimated?: boolean }>;
  /** Real wallets: the account's total unrealized P&L, the token list's footer (null: not known). */
  totalPnl?: TotalPnl | null;
}

/** Left column of the home screen: balance, actions, tokens/NFTs. */
export function WalletOverview({ balance, tokens, nfts, onAction, compact = false, footer, tokenPnl, totalPnl }: WalletOverviewProps) {
  const assetTab = useWalletUiStore((s) => s.assetTab);
  const setAssetTab = useWalletUiStore((s) => s.setAssetTab);
  const showNetworks = useWalletUiStore((s) => s.showNetworks);
  const toggleNetworks = useWalletUiStore((s) => s.toggleNetworks);

  return (
    <Panel variant="warm" className={styles.column} aria-label="Wallet" data-compact={compact}>
      <BalanceSummary eth={balance.eth} usdValue={balance.usd} currency={balance.currency} change24hPct={balance.change24hPct} usdKnown={balance.usdKnown} status={balance.status} />
      <div className={styles.actions} data-tutorial="quick-actions">
        <QuickActions onAction={onAction} />
      </div>
      <SegmentedTabs tabs={tabs} value={assetTab} onChange={setAssetTab} label="Assets" idPrefix="assets" />
      <div role="tabpanel" id={`assets-panel-${assetTab}`} aria-labelledby={`assets-tab-${assetTab}`} className={styles.assets}>
        {assetTab === "tokens" ? <TokenList tokens={tokens} showNetworks={showNetworks} onToggleNetworks={toggleNetworks} pnl={tokenPnl} total={totalPnl} /> : <NftGrid nfts={nfts} />}
      </div>
      {assetTab === "tokens" && footer}
    </Panel>
  );
}
