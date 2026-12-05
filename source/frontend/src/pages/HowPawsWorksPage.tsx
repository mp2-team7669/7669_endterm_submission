/**
 * How PAWS works (side menu → Help → How PAWS works; text from "How PAWS works - page copy"): what stays on the
 * device, what is shared and with whom, the AI choices, the safety nets and what PAWS can't hide. Mittens on the right
 * answers questions about privacy. Read-only: the "View details" links open the screens that change those settings.
 * The phone shows the panel alone (mobile/pages.tsx), without the zkAPI credits it has no screen for.
 */
// @pipeline ui
import { useNavigate } from "react-router";
import { AI_AGENTS_PATH, useBackHome } from "@/app/navigation";
import { Icon, type IconName } from "@/components/Icon";
import { MainLayout } from "@/components/MainLayout";
import { Panel } from "@/components/Panel";
import { ChatPanel } from "@/features/chat";
import { openSettingsSection } from "@/features/settings";
import menu from "./MenuScreen.module.css";
import styles from "./HowPawsWorksPage.module.css";

const prompts = ["How is my data kept private?", "What does Mittens send to the AI?", "What is max privacy mode?", "Can PAWS see my wallet?"];

const summary: { icon: IconName; title: string; text: string }[] = [
  { icon: "lock", title: "Your wallet", text: "An Ethereum wallet on Sepolia. Your keys and recovery phrase stay on your device, and the AI never sees them." },
  { icon: "mic", title: "Mittens, your helper", text: "Ask by typing or speaking in English. Mittens prepares payments, and you approve them with your PIN." },
  { icon: "eyeOff", title: "Private by design", text: "Personal details are hidden before a cloud AI sees your message, and requests travel over Tor." },
];

type Access = "Blocked" | "Allowed" | "Masked";
const dataRows: [string, string, Access][] = [
  ["Keys, recovery phrase and PIN", "Stay on your device. Never sent to the AI.", "Blocked"],
  ["Names, addresses and amounts you type", "Swapped for placeholders before a cloud AI sees them", "Masked"],
  ["Balances and history", "Cloud AI gets rough summaries only, such as token shares or spending patterns, never your exact figures", "Masked"],
  ["Your chat messages", "A masked copy goes to the cloud AI. With a local model, it stays on your device.", "Masked"],
  ["Voice and PDF invoices", "Turned into text and checked on your device", "Masked"],
  ["Wallet address and transactions", "Sent to Ethereum nodes over Tor. Transactions are public on the blockchain.", "Allowed"],
];
const accessIcon: Record<Access, IconName> = { Blocked: "close", Allowed: "check", Masked: "lock" };

const serviceRows: [string, string, string][] = [
  ["Ethereum nodes", "Your addresses, lookups and signed transactions", "To read balances and send transactions"],
  [
    "NEAR AI",
    "A masked copy of your message. By default it goes encrypted through the PAWS AI node, which sees usage and a payment proof. With your own key, NEAR can link it to your account.",
    "Answers Mittens' chats",
  ],
  ["OpenRouter (optional)", "The masked message and your OpenRouter key", "Another AI choice or backup"],
  ["Web search: Tavily, Exa or Firecrawl", "A short search query, with wallet addresses and keys blocked", "News and safety questions"],
];

const safetyNets: [string, string][] = [
  ["You approve payments.", "Check the details, then enter your PIN."],
  ["Scheduled payments are the exception.", "You approve a schedule once, and it then pays within those limits without asking each time. You can pause or cancel it, or freeze all schedules."],
  ["Warnings before mistakes.", "PAWS checks addresses, balances and limits, and flags look-alikes of saved contacts."],
  ["Trick detection.", "Messages and web results are screened for attempts to hijack Mittens."],
  ["Auto-lock.", "PAWS locks after a period of inactivity."],
  ["Get your credits back.", "Withdraw unused credits. If the AI service is gone or misbehaving, Terminate node withdraws without its help. It takes a 1-hour wait, can't be undone, and pays your main account."],
];

const protections: { heading: string; items: [string, string][] }[] = [
  {
    heading: "On automatically",
    items: [
      ["Hidden details:", "Cloud AI gets placeholders in place of names, addresses and amounts."],
      ["Tor:", "Hides your IP address from AI, Ethereum and data services, except for model downloads and a backup ETH price check."],
      ["Encrypted storage:", "Your saved data is locked with your device password."],
    ],
  },
  { heading: "On by default", items: [["Light client:", "Checks blockchain data with cryptographic proofs instead of trusting a node's word. You can turn it off in Settings."]] },
  {
    heading: "Your choice",
    items: [
      ["Stealth payments:", "Batch payments to saved contacts go to one-time addresses. Contacts must have registered for this."],
      ["Max privacy:", "Switches Mittens to a local model, shows full addresses, warns on new recipients and every payment, and turns on the light client. It needs a downloaded model."],
    ],
  },
];

const cantHide = [
  "Blockchain transactions are public and can sometimes be linked by address or timing.",
  "Ethereum nodes still see which addresses are looked up, even though Tor hides your IP.",
  "Masking is automatic and may not catch every personal detail. Some words, such as token and app names, stay visible.",
];

export default function HowPawsWorksPage() {
  const backHome = useBackHome();
  const navigate = useNavigate();
  return (
    <MainLayout mainClassName={menu.main}>
      <HowPawsWorksPanel onBack={backHome} onAiAgents={() => navigate(AI_AGENTS_PATH)} />
      <ChatPanel raised suggestions={prompts} />
    </MainLayout>
  );
}

/** The page's content. Without `onAiAgents` (the phone) the zkAPI credits row is left out. */
export function HowPawsWorksPanel({ onBack, onAiAgents }: { onBack: () => void; onAiAgents?: () => void }) {
  const models: { icon: IconName; title: string; text: string; open: () => void }[] = [
    ...(onAiAgents
      ? [
          {
            icon: "dollar" as const,
            title: "NEAR AI zkAPI (default)",
            text: "Pay with credits bought in Sepolia ETH. Your deposit is public on the blockchain, but payment proofs don't reveal which deposit is paying.",
            open: onAiAgents,
          },
        ]
      : []),
    {
      icon: "lock",
      title: "Your own key",
      text: "Use a NEAR AI or OpenRouter key. NEAR can link requests to your account. OpenRouter requests don't get the secure-hardware check or end-to-end encryption. Keys are saved only in your encrypted local data.",
      open: () => openSettingsSection("aiFallback"),
    },
    { icon: "monitor", title: "Local models", text: "Free, and your messages stay on your device. You download the model first.", open: () => openSettingsSection("models") },
  ];

  return (
    <Panel variant="menu" className={`${menu.panel} ${styles.page}`} aria-labelledby="how-title">
      <div className={menu.header}>
        <button type="button" className={menu.back} onClick={onBack} aria-label="Back">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 id="how-title" className={menu.title}>
          How PAWS works
        </h1>
      </div>
      <p className={styles.text}>PAWS currently runs on the Sepolia test network only.</p>

      <div className={styles.summary}>
        {summary.map((s) => (
          <section key={s.title} className={`${styles.box} ${styles.summaryBox}`}>
            <Icon name={s.icon} size={40} strokeWidth={1.6} className={styles.bigIcon} />
            <div>
              <h2 className={styles.boxTitle}>{s.title}</h2>
              <p className={styles.text}>{s.text}</p>
            </div>
          </section>
        ))}
      </div>

      <div className={styles.pair}>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>Where your data goes</h2>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Data</th>
                <th>Where it goes</th>
                <th>Access</th>
              </tr>
            </thead>
            <tbody>
              {dataRows.map(([data, where, access]) => (
                <tr key={data}>
                  <td>{data}</td>
                  <td>{where}</td>
                  <td>
                    <span className={`${styles.access} ${styles[access]}`}>
                      <Icon name={accessIcon[access]} size={14} strokeWidth={2.4} />
                      {access}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>What PAWS connects to</h2>
          <p className={styles.text}>The main services, what they get, and why.</p>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Service</th>
                <th>What it gets</th>
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {serviceRows.map(([service, gets, why]) => (
                <tr key={service}>
                  <th scope="row">{service}</th>
                  <td>{gets}</td>
                  <td>{why}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className={styles.small}>These requests go over Tor.</p>
        </section>
      </div>

      <div className={styles.pair}>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>AI models and credits</h2>
          <p className={styles.text}>Pick how Mittens thinks. Change it under the chat box.</p>
          <ul className={styles.list}>
            {models.map((m) => (
              <li key={m.title} className={styles.item}>
                <Icon name={m.icon} size={24} className={styles.itemIcon} />
                <div className={styles.itemBody}>
                  <div className={styles.itemHead}>
                    <h3 className={styles.itemTitle}>{m.title}</h3>
                    <button type="button" className={styles.details} onClick={m.open}>
                      View details ›
                    </button>
                  </div>
                  <p className={styles.small}>{m.text}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className={styles.small}>If the default AI can&apos;t answer, PAWS asks before using one of your keys.</p>
        </section>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>Safety nets</h2>
          <ul className={styles.list}>
            {safetyNets.map(([lead, text]) => (
              <li key={lead} className={styles.item}>
                <Icon name="check" size={24} className={styles.itemIcon} />
                <p className={styles.text}>
                  <strong className={styles.strong}>{lead}</strong> {text}
                </p>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div className={styles.pair}>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>Privacy protections</h2>
          {protections.map((group) => (
            <div key={group.heading} className={styles.itemBody}>
              <h3 className={styles.itemTitle}>{group.heading}</h3>
              <ul className={styles.list}>
                {group.items.map(([lead, text]) => (
                  <li key={lead} className={styles.item}>
                    <Icon name="lock" size={20} className={styles.itemIcon} />
                    <p className={styles.small}>
                      <strong className={styles.strong}>{lead}</strong> {text}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
        <section className={styles.box}>
          <h2 className={styles.boxTitle}>What PAWS can&apos;t hide</h2>
          <ul className={styles.list}>
            {cantHide.map((text) => (
              <li key={text} className={styles.item}>
                <Icon name="eye" size={24} className={styles.itemIcon} />
                <p className={styles.text}>{text}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Panel>
  );
}
