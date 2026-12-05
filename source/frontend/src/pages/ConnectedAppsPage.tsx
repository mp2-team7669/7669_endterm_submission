/**
 * Connected apps (Figma, side menu → Connected apps): the apps list on the left, Mittens on the right
 * with the same big greeting as the home screen. UI only, mock data.
 */
import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { ConnectedAppsPanel, connectedAppsPrompts } from "@/features/connectedApps";
import styles from "./MenuScreen.module.css";

export default function ConnectedAppsPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <ConnectedAppsPanel onBack={backHome} />
      <ChatPanel raised suggestions={connectedAppsPrompts} />
    </MainLayout>
  );
}
