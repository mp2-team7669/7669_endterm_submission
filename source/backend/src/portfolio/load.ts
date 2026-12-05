// @pipeline pnl
/**
 * Everything P&L needs, read through Platform: one loader for the P&L screens (frontend usePnl) and the
 * chat (pipeline/harness/appPnl.ts). Local reads only, plus the public ETH price charts the Markets
 * screen uses (the same request for everyone: nothing about the account or its times leaves the device).
 */
import { MarketHistory } from "../market/schema";
import type { Platform } from "../platform/types";
import { openingTime, priceAtFrom, rangesFor, toPnlEvents } from "./events";
import { computePnl, type PnlResult, type PriceNow } from "./pnl";
import { buildRecords, type TxRecord } from "./records";

export interface PnlInputs {
  records: TxRecord[];
  /** When PAWS first saw the account (events.ts openingTime). */
  openingAt: number;
  /** ETH [time ms, close], oldest first. */
  ethPoints: [number, number][];
}

export type PnlPlatform = Pick<Platform, "storage"> & Partial<Pick<Platform, "transactions" | "market">>;

/** Reads the account's history, first-seen time and the ETH charts that cover it. Throws if the history can't be read. */
export async function loadPnlInputs(platform: PnlPlatform, chainId: string, account: string, now: number = Date.now()): Promise<PnlInputs> {
  const tx = platform.transactions;
  if (!tx) throw new Error("transaction history isn't available here");
  const [tracked, incoming, since] = await Promise.all([
    tx.listTracked(chainId, account),
    tx.listIncoming ? tx.listIncoming(chainId, account).catch(() => []) : Promise.resolve([]),
    tx.monitoredSince ? tx.monitoredSince(chainId, account).catch(() => null) : Promise.resolve(null),
  ]);
  const records = await buildRecords(tracked, incoming, (key) => platform.storage.get<unknown>(key));
  const openingAt = openingTime(since, records, now);
  const market = platform.market;
  // Sidecar replies are checked before use; no charts → no prices at the time (costs stay unknown).
  const series = market ? await Promise.all(rangesFor(openingAt, now).map(async (r) => MarketHistory.parse(await market.history("ETH", r)))) : [];
  const ethPoints = series.flatMap((h) => h.points).sort((a, b) => a[0] - b[0]);
  return { records, openingAt, ethPoints };
}

/** P&L from loaded inputs, the live balances (symbol → amount) and today's prices. */
export function pnlFrom(inputs: PnlInputs, balances: Readonly<Record<string, number>>, priceNow: PriceNow): PnlResult {
  return computePnl(toPnlEvents(inputs.records), balances, priceAtFrom(inputs.ethPoints), priceNow, inputs.openingAt);
}
