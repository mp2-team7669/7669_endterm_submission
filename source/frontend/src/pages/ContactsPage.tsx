/**
 * Address book (Figma, side menu → Address book): saved contacts on the left, Mittens on the right
 * with the full greeting (kitten), as on Home (see features/contacts). A contact's page shows the
 * transactions with them and "Send money", which opens the Send flow on the home screen.
 */
import { useNavigate } from "react-router";
import { HOME_PATH, useBackHome, type HomeNavState } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { ChatPanel } from "@/features/chat";
import { AddressBookPanel, addressBookPrompts } from "@/features/contacts";
import styles from "./MenuScreen.module.css";

export default function ContactsPage() {
  const navigate = useNavigate();
  const backHome = useBackHome();
  const send: HomeNavState = { action: "send" };
  return (
    <MainLayout mainClassName={styles.main}>
      <AddressBookPanel onBack={backHome} onSendMoney={(c) => navigate(HOME_PATH, { state: { ...send, sendTo: c.address } })} />
      <ChatPanel raised suggestions={addressBookPrompts} />
    </MainLayout>
  );
}
