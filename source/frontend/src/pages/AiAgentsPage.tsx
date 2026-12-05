/**
 * AI agents and payments (side menu → AI agents and control), as the design team's "Desktop Changes" screens:
 * Credits left (the AI balance: Top up, Withdraw unused, Terminate node; ZkapiSection), How payments work, Buy credits,
 * Credits per message, then Mittens' payment rules, scheduled payments and the AI runtime (MenuScreen rows).
 */
import { useEffect } from "react";
import { useNavigate } from "react-router";
import { SCHEDULES_PATH, useBackHome } from "@/app/navigation";
import { Icon } from "@/components/Icon";
import { MainLayout } from "@/components/MainLayout";
import { Panel } from "@/components/Panel";
import { Toggle } from "@/components/Toggle";
import { ChatPanel } from "@/features/chat";
import { cloudModels, localModels } from "@/features/chat/mockData";
import { BuyCredits, CreditsPerMessage } from "@/features/credits";
import { OnlyContactsSwitch, openSettingsSection, useSettingsStore } from "@/features/settings";
import { ZkapiSection } from "@/features/settings/components/ZkapiSection";
import { useAssistantStore } from "@/store/assistantStore";
import { useMarketStore } from "@/store/marketStore";
import styles from "./MenuScreen.module.css";
import page from "./AiAgentsPage.module.css";

/** Figma "How payments work". */
const HOW_PAYMENTS_WORK = [
  { title: "Pay as you go", text: "No monthly or yearly subscription. You buy credits once and use them whenever you like." },
  { title: "Charged per message", text: "Each NEAR AI message uses credits. Longer prompts and replies use more. OpenRouter is billed to your own key, not your credits." },
  { title: "Local models are free", text: "Models you download run on your device. Switch Mittens to Local and nothing is charged." },
  { title: "Private by design", text: "We don’t use free model tiers because they need an account that identifies you. Payments are private, so providers only see that a request was paid for, not who sent it." },
  { title: "Withdraw any time", text: "Unused credits never expire. Take your money back whenever you want, with no time limit." },
];

export function AiAgentsPage() {
  const navigate = useNavigate();
  const backHome = useBackHome();
  const { runtime, cloudModel, localModel } = useAssistantStore();
  // TODO(product): "Ask me before every payment" is kept in memory only (settings store). "Only pay people in my
  // address book" is the Rust-backed OnlyContactsSwitch (SG-11).
  const { askBeforeEveryPayment, set: setSettings } = useSettingsStore();

  useEffect(() => useMarketStore.getState().start(), []); // the ETH price for the dollar amounts

  const modelName =
    runtime === "local"
      ? `Local on-device model${localModel ? ` (${localModels.find((m) => m.id === localModel)?.name ?? localModel})` : ""}, free`
      : (cloudModels.find((m) => m.value === cloudModel)?.label ?? cloudModel);

  return (
    <MainLayout mainClassName={styles.main}>
      <Panel variant="menu" className={styles.panel} aria-labelledby="ai-agents-title">
        <div className={styles.header}>
          <button type="button" className={styles.back} onClick={backHome} aria-label="Back to home">
            <Icon name="back" size={24} strokeWidth={2.2} />
          </button>
          <h1 id="ai-agents-title" className={styles.title}>
            AI agents and payments
          </h1>
        </div>

        <ZkapiSection />

        <section className={page.box} aria-labelledby="how-payments-title">
          <h2 id="how-payments-title" className={page.heading}>
            How payments work
          </h2>
          {HOW_PAYMENTS_WORK.map((p) => (
            <div key={p.title} className={page.point}>
              <h3 className={page.pointTitle}>{p.title}</h3>
              <p className={page.pointText}>{p.text}</p>
            </div>
          ))}
        </section>

        <BuyCredits />
        <CreditsPerMessage />

        <ul className={styles.rows}>
          <li className={styles.row}>
            <span className={styles.rowText}>
              <span className={styles.rowLabel}>Ask me before every payment</span>
              <span className={styles.rowHelp}>Mittens prepares payments; nothing is signed until you approve it.</span>
            </span>
            <Toggle label="Ask me before every payment" checked={askBeforeEveryPayment} onChange={(v) => setSettings({ askBeforeEveryPayment: v })} />
          </li>
          <li>
            <OnlyContactsSwitch />
          </li>
          <li className={styles.row}>
            <span className={styles.rowText}>
              <span className={styles.rowLabel}>Scheduled payments</span>
              <span className={styles.rowHelp}>Manage recurring and automated agent payments.</span>
            </span>
            <button type="button" className={styles.rowButton} onClick={() => navigate(SCHEDULES_PATH)}>
              Open schedules
            </button>
          </li>
          <li className={styles.row}>
            <span className={styles.rowText}>
              <span className={styles.rowLabel}>AI runtime &amp; fallback</span>
              <span className={styles.rowHelp}>Currently using {modelName}.</span>
            </span>
            <button type="button" className={styles.rowButton} onClick={() => openSettingsSection("aiFallback")}>
              AI settings
            </button>
          </li>
        </ul>

      </Panel>
      <ChatPanel raised />
    </MainLayout>
  );
}
