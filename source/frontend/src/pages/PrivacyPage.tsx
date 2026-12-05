import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { PrivacyToolsPanel, settingsPrompts } from "@/features/settings";
import styles from "./MenuScreen.module.css";

export default function PrivacyPage({ initialTab }: { initialTab?: "stealth" | "pool" }) {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <PrivacyToolsPanel onBack={backHome} initialTab={initialTab} />
      <ChatPanel raised suggestions={settingsPrompts} />
    </MainLayout>
  );
}
