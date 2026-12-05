// @pipeline ui
/** The tour's copy and what each step points at (Figma page "Tutorial 2", frames 01–07). */

export interface TutorialStep {
  title: string;
  body?: string;
  points?: readonly { title: string; text: string }[];
  /** Step 1's reassurance line. */
  safety?: string;
  /** Step 7's closing line. */
  outro?: string;
  /** Home regions to light up (resolved in Tutorial.tsx); none = a centred card. */
  targets: readonly string[];
  /** The side menu is open for this step. */
  menu?: boolean;
  /** Mittens' picture (public/animations/tutorial/step-N.png). */
  art: number;
  next: string;
  skip: boolean;
  back: boolean;
}

export const STEPS: readonly TutorialStep[] = [
  {
    title: "Hi, I’m Mittens!",
    body: "I live in this chat. Just ask, and I’ll help you send, swap and keep an eye on your crypto.",
    safety: "Nothing moves without your PIN.",
    targets: [],
    art: 1,
    next: "Show me around",
    skip: true,
    back: false,
  },
  {
    title: "Your wallet at a glance",
    body: "Your balance is up top, with your tokens and NFTs below. Tap Show networks to see them by chain.",
    targets: ["balance", "assets"],
    art: 2,
    next: "Next",
    skip: true,
    back: true,
  },
  {
    title: "One tap and done",
    points: [
      {
        title: "Swap, Send, Buy, Receive, Gift",
        text: "I’ll always ask for your PIN before anything leaves.",
      },
      {
        title: "Scheduled payments",
        text: "Repeat payments like Netflix. Edit or revoke them anytime.",
      },
    ],
    targets: ["quick-actions", "scheduled-payments"],
    art: 3,
    next: "Next",
    skip: true,
    back: true,
  },
  {
    title: "Just ask me",
    points: [
      {
        title: "Type or talk",
        text: "Type, or tap the mic and just say it. The clip shares a PDF.",
      },
      {
        title: "Pick how I think",
        text: "NEAR AI by default. Bring your own OpenRouter key, or run me locally for free.",
      },
      {
        title: "Credits",
        text: "Tap ⚡ to see your credits. Top up anytime, withdraw what’s left.",
      },
    ],
    targets: ["composer"],
    art: 4,
    next: "Next",
    skip: true,
    back: true,
  },
  {
    title: "Choose how Mittens runs",
    points: [
      {
        title: "Use your own API key",
        text: "Enter your NEAR AI or OpenRouter key in Settings to use your own cloud account.",
      },
      {
        title: "Private zkAPI inference",
        text: "Top up AI credits with ETH for private cloud inference — no account needed.",
      },
      {
        title: "Free local models",
        text: "Run Mittens offline on your device for free, with models recommended for your system specs.",
      },
    ],
    targets: ["ai-options"],
    art: 4,
    next: "Next",
    skip: true,
    back: true,
  },
  {
    title: "Everything else lives here",
    points: [
      {
        title: "Wallets",
        text: "Accounts, apps, networks, contacts and history.",
      },
      { title: "Finance", text: "Markets and news." },
      {
        title: "AI agents and control",
        text: "Scheduled payments, privacy and AI credits.",
      },
      { title: "Preferences", text: "Settings, security and passwords." },
      { title: "Help", text: "Help and how PAWS works." },
    ],
    targets: ["menu"],
    menu: true,
    art: 5,
    next: "Next",
    skip: true,
    back: true,
  },
  {
    title: "Safe and private, always",
    points: [
      {
        title: "You’re always in charge",
        text: "I can get things ready, but nothing moves until you enter your PIN.",
      },
      {
        title: "Max privacy mode",
        text: "Turn on max privacy mode to go fully anonymous. Read more in How PAWS works.",
      },
      {
        title: "Auto-lock",
        text: "Step away and I’ll lock up and nap till you’re back.",
      },
    ],
    outro: "You’re all set! Ask me anything, anytime. 🐾",
    targets: [],
    art: 6,
    next: "Start using PAWS",
    skip: false,
    back: true,
  },
];
