/**
 * Scheduled payments (side menu → Scheduled payments): the selected account's real schedules.
 * Left column, top to bottom: the heading, the Agent account, "New scheduled payment", then upcoming
 * and past payments. Right:
 * Mittens with the full greeting (kitten) and this screen's prompts, split 60 : 40 like the other
 * side-menu screens (MenuScreen.module.css). Cancelling asks "Revoke <name>?" first (RevokeDialog).
 * Schedules come from the encrypted database through schedulesStore; demo wallets have none.
 */
import { useEffect, useMemo, useState } from "react";
import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { Panel } from "@/components/Panel";
import { AgentAccountCard, FreezeDialog, NewScheduleForm, RevokeDialog, SchedulesHeader, SchedulesPanel, schedulesPrompts } from "@/features/schedules";
import { useCurrentAccount } from "@/features/wallet";
import { useSchedulesStore } from "@/store/schedulesStore";
import menu from "./MenuScreen.module.css";
import styles from "./SchedulesPage.module.css";

export default function SchedulesPage() {
  const backHome = useBackHome();
  const { isMock, account, currentWallet } = useCurrentAccount();
  const { payments, past, loading, error, load, cancel } = useSchedulesStore();

  const address = isMock ? null : (account?.address ?? null);
  const walletId = currentWallet ? (currentWallet.id ?? currentWallet.name) : null;
  const owner = useMemo(() => (address && walletId ? { walletId, from: address } : null), [address, walletId]);
  const listWallet = isMock ? null : walletId;
  useEffect(() => void load(listWallet, address), [listWallet, address, load]);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [freezeOpen, setFreezeOpen] = useState(false);
  const revoking = payments.find((p) => p.id === revokingId) ?? null;

  return (
    <MainLayout
      mainClassName={menu.main}
      overlays={
        <>
          <RevokeDialog
            payment={revoking}
            walletId={walletId}
            onCancel={() => setRevokingId(null)}
            onConfirm={(id) => cancel(id)}
          />
          <FreezeDialog
            open={freezeOpen}
            walletId={walletId}
            onClose={() => setFreezeOpen(false)}
            onFrozen={() => void load(listWallet, address)}
          />
        </>
      }
    >
      <Panel variant="menu" className={`${menu.panel} ${styles.column}`} aria-labelledby="schedules-title">
        <SchedulesHeader onBack={backHome} onFreezeAll={walletId ? () => setFreezeOpen(true) : undefined} />
        <AgentAccountCard owner={owner} />
        <NewScheduleForm owner={owner} onCreated={() => void load(listWallet, address)} />
        <SchedulesPanel className={styles.list} payments={payments} past={past} loading={loading} error={error} onRevoke={setRevokingId} />
      </Panel>
      <ChatPanel raised suggestions={schedulesPrompts} />
    </MainLayout>
  );
}
