/**
 * Signings (side menu → Wallets → Signings): sign a text or a document on the left, Mittens on the
 * right, as on the Address book.
 */
import { useBackHome } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { SigningPanel, signingPrompts } from "@/features/signing";
import styles from "./MenuScreen.module.css";

export default function SigningsPage() {
  const backHome = useBackHome();
  return (
    <MainLayout mainClassName={styles.main}>
      <SigningPanel onBack={backHome} />
      <ChatPanel raised suggestions={signingPrompts} />
    </MainLayout>
  );
}
