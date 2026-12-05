import { useNavigate } from "react-router";
import { STEALTH_PATH, useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { MaxPrivacyPanel, settingsPrompts } from "@/features/settings";
import styles from "./MenuScreen.module.css";

/** Menu → Privacy → Max privacy. Mittens beside it also hosts the local-model download dialog the page opens. */
export default function MaxPrivacyPage() {
  const backHome = useBackHome();
  const navigate = useNavigate();
  return (
    <MainLayout mainClassName={styles.main}>
      <MaxPrivacyPanel onBack={backHome} onOpenStealth={() => navigate(STEALTH_PATH)} />
      <ChatPanel raised suggestions={settingsPrompts} />
    </MainLayout>
  );
}
