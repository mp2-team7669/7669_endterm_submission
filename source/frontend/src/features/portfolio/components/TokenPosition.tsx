import { useEffect } from "react";
import { useSettingsStore } from "@/features/settings/store";
import { useCurrentAccount, useHoldings, useHoldingsStore } from "@/features/wallet";
import { useMarketStore } from "@/store/marketStore";
import { usePnl } from "../usePnl";
import { PositionCard } from "./PositionCard";

/**
 * The current account's position in one token, for its Markets page. Nothing for mock wallets, while
 * loading, or when the account has never held the token.
 */
export function TokenPosition({ symbol }: { symbol: string }) {
  const { isMock, account } = useCurrentAccount();
  const address = isMock ? undefined : account?.address;
  const holdings = useHoldings(address);
  const load = useHoldingsStore((s) => s.load);
  const currency = useSettingsStore((s) => s.currency);
  const fxRates = useMarketStore((s) => s.fxRates);
  const loadFx = useMarketStore((s) => s.loadFx);
  useEffect(() => {
    if (address) void load(address);
  }, [address, load]);
  useEffect(() => loadFx(currency), [currency, loadFx]);

  const pnl = usePnl(address, holdings.tokens, holdings.loadedAt !== null);
  const t = pnl.status === "ready" ? pnl.result.tokens.find((x) => x.token === symbol) : undefined;
  if (!t) return null;
  const rate = currency === "USD" ? 1 : (fxRates[currency] ?? null);
  return <PositionCard pnl={t} currency={rate !== null ? currency : "USD"} rate={rate ?? 1} />;
}
