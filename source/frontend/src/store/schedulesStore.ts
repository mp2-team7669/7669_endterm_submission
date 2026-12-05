/**
 * The selected account's scheduled payments, shared by the home screen card and the Scheduled
 * payments screen, so a pause or cancel in one shows in the other. Loaded from the encrypted
 * database (features/schedules/api.ts); every change goes to the backend first and the list is
 * reloaded from it, never patched in memory. Demo (mock) wallets have none.
 *
 * Filtered by `wallet` (the name the form saved it under) and `owner` (the account it was created from).
 * Not by `account` or `payer`: a schedule pays from the wallet's agent account through its session key
 * (Lane B), so neither is an address the user selects. A schedule from before `owner` was stored (null)
 * shows on every account of its wallet.
 */
import { create } from "zustand";
import { isTauri } from "@tauri-apps/api/core";
import * as schedulesApi from "@/features/schedules/api";
import { toPast, toPayment, type PastPayment, type ScheduledPayment } from "@/features/schedules/model";

interface SchedulesState {
  payments: ScheduledPayment[];
  past: PastPayment[];
  /** The wallet the lists are for (`currentWallet.id ?? currentWallet.name`), or null when nothing is loaded. */
  wallet: string | null;
  /** The selected account in that wallet (lowercase), or null when nothing is loaded. */
  account: string | null;
  loading: boolean;
  error: string | null;
  /** Loads the schedules `account` of `wallet` created, and their past payments. Null (demo wallets) empties the lists. */
  load: (wallet: string | null, account: string | null) => Promise<void>;
  pause: (id: string) => Promise<void>;
  /** Resumes with the wallet's PIN; rejects (wrong PIN, revoked authorization) so the PIN dialog can say why. */
  resume: (id: string, pin: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const useSchedulesStore = create<SchedulesState>()((set, get) => ({
  payments: [],
  past: [],
  wallet: null,
  account: null,
  loading: false,
  error: null,

  async load(wallet, account) {
    const owner = account?.toLowerCase() ?? null;
    if (wallet === null || owner === null || !isTauri()) return set({ payments: [], past: [], wallet: null, account: null, loading: false, error: null });
    set({ loading: true, wallet, account: owner });
    const current = () => get().wallet === wallet && get().account === owner;
    try {
      const mine = (await schedulesApi.listSchedules()).filter((s) => s.wallet === wallet && (s.owner === null || s.owner.toLowerCase() === owner));
      const occurrences = await Promise.all(mine.map(async (s) => (await schedulesApi.listOccurrences(s.id)).map((o) => ({ s, o }))));
      if (!current()) return; // the selection changed while loading
      set({
        payments: mine.map(toPayment).filter((p): p is ScheduledPayment => p !== null),
        past: occurrences
          .flat()
          .sort((a, b) => b.o.scheduledFor - a.o.scheduledFor)
          .map(({ s, o }) => toPast(s, o))
          .filter((p): p is PastPayment => p !== null),
        loading: false,
        error: null,
      });
    } catch (e) {
      if (current()) set({ loading: false, error: message(e) });
    }
  },

  async pause(id) {
    try {
      await schedulesApi.pauseSchedule(id);
      await get().load(get().wallet, get().account);
    } catch (e) {
      set({ error: message(e) });
    }
  },

  async resume(id, pin) {
    await schedulesApi.resumeSchedule(id, pin);
    await get().load(get().wallet, get().account);
  },

  async cancel(id) {
    try {
      await schedulesApi.cancelSchedule(id);
      await get().load(get().wallet, get().account);
    } catch (e) {
      set({ error: message(e) });
    }
  },
}));
