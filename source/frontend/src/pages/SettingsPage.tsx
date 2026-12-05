/**
 * Settings (Figma, side menu → Settings): the settings on the left, Mittens on the right with the
 * full greeting (kitten). Replaces the old temporary encryption test screen; its device-password
 * flow now lives in the Password section (features/settings).
 */
import { useNavigate } from "react-router";
import { DEV_TOOLS_PATH, useBackHome } from "@/app/navigation";
import { DEV_TOOLS } from "@/lib/devSteps";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { SettingsPanel, settingsPrompts } from "@/features/settings";
import styles from "./MenuScreen.module.css";

export default function SettingsPage() {
  const navigate = useNavigate();
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <SettingsPanel onBack={backHome} {...(DEV_TOOLS ? { onOpenDevTools: () => navigate(DEV_TOOLS_PATH) } : {})} />
      <ChatPanel raised suggestions={settingsPrompts} />
    </MainLayout>
  );
}
