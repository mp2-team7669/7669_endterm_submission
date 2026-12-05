/**
 * Networks (Figma, side menu → Networks): the networks list on the left, Mittens on the right with
 * the text-only greeting and this screen's prompts. UI only.
 */
import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { NetworksPanel, networksPrompts } from "@/features/networks";
import styles from "./MenuScreen.module.css";

export default function NetworksPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <NetworksPanel onBack={backHome} />
      <ChatPanel raised suggestions={networksPrompts} />
    </MainLayout>
  );
}
