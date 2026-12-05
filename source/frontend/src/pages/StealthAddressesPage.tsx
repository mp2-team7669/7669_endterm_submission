import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { StealthAddressesPanel, settingsPrompts } from "@/features/settings";
import styles from "./MenuScreen.module.css";

export default function StealthAddressesPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <StealthAddressesPanel onBack={backHome} />
      <ChatPanel raised suggestions={settingsPrompts} />
    </MainLayout>
  );
}
