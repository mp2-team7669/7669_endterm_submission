import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { PrivatePoolPanel, settingsPrompts } from "@/features/settings";
import styles from "./MenuScreen.module.css";

export default function PrivatePoolPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <PrivatePoolPanel onBack={backHome} />
      <ChatPanel raised suggestions={settingsPrompts} />
    </MainLayout>
  );
}
