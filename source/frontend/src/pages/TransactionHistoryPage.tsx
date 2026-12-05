/**
 * Transaction history (Figma, side menu → Transaction history): the list on the left, Mittens on
 * the right with the full greeting (kitten), as on Home (see features/history). Its "Expenditures"
 * button opens the expenditures view in place, with a back arrow to the list.
 */
import { useState } from "react";
import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { ExpendituresPanel } from "@/features/expenditures";
import { historyPrompts, TransactionHistoryPanel } from "@/features/history";
import styles from "./MenuScreen.module.css";

const expenditurePrompts = ["What can I do on this page?", "What are buckets?", "How is this calculated?"];

export default function TransactionHistoryPage() {
  const backHome = useBackHome();
  const [expenditures, setExpenditures] = useState(false);
  return (
    <MainLayout mainClassName={styles.main}>
      {expenditures ? (
        <ExpendituresPanel onBack={() => setExpenditures(false)} backLabel="Back to transaction history" />
      ) : (
        <TransactionHistoryPanel onBack={backHome} onOpenExpenditures={() => setExpenditures(true)} />
      )}
      <ChatPanel raised suggestions={expenditures ? expenditurePrompts : historyPrompts} />
    </MainLayout>
  );
}
