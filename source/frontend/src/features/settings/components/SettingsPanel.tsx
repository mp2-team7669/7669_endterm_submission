/**
 * Figma "Settings" (side menu → Settings), trimmed to what the app uses for now:
 * Preferences and display, Safety warnings, Agent permissions (the two switches), AI fallback, Notifications
 * (one switch), Security and passwords (auto-lock, the device password, the recovery phrase). Each section folds open
 * like the prototype. Currency, the default account and the safety warnings are the saved settings
 * the agent reads (../api.ts), the same ones chat changes; Password talks to the encrypted storage; the rest is UI only.
 */
// @pipeline ui
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { MAX_FOLLOWED_TOKENS, SEPOLIA, tokenSymbol as validateTokenSymbol } from "@paws/core/chain";
import { onTokenRegistryUpdated } from "@/lib/backendEvents";
import { shortenAddress } from "@/components/AddressChip";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { useCurrentAccount } from "@/features/wallet";
import {
  notificationApi,
  type FollowedTokensConfig,
  type NotificationPreferences,
  type UnlistedTokenEntry,
} from "@/features/notifications";
import { getLlmStatus, setNearKey, setOpenRouterKey, setWebSearchKey, type LlmStatusView } from "@/lib/backend";
import { KEYED_LABELS, type KeyedProvider } from "@/store/webSearchStore";
import * as api from "../api";
import { useSettingsStore, type Theme } from "../store";
import { Fold, PHONE } from "./Fold";
import { COMPUTER } from "@/lib/phone";
import { OnlyContactsSwitch } from "./OnlyContactsSwitch";
import { SecuritySection } from "./PasswordSection";
import { useSectionRequestStore } from "../sectionRequest";
import styles from "./SettingsPanel.module.css";

type SectionId = "display" | "safety" | "agent" | "privacy" | "aiFallback" | "zkapi" | "models" | "notifications" | "password" | "phrase" | "devtools";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `onOpenDevTools` shows the Dev tools section; the page passes it only in dev and shipped test builds. */
export function SettingsPanel({ onBack, onOpenDevTools }: { onBack: () => void; onOpenDevTools?: () => void }) {
  // Every section starts closed: a short list of headings, one open at a time.
  const [open, setOpen] = useState<SectionId | null>(() => useSectionRequestStore.getState().take());
  const toggle = (id: SectionId) => setOpen(open === id ? null : id);

  return (
    <Panel variant="menu" className={styles.panel} aria-label="Settings">
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>Settings</h1>
      </div>

      <div className={styles.scroll}>
        <Section id="display" title="Preferences and display" open={open === "display"} onToggle={toggle}>
          <DisplaySection />
        </Section>
        <Section id="safety" title="Safety warnings" open={open === "safety"} onToggle={toggle}>
          <SafetySection />
        </Section>
        <Section id="agent" title="Agent permissions" open={open === "agent"} onToggle={toggle}>
          <AgentSection />
        </Section>
        <Section id="aiFallback" title="AI fallback" open={open === "aiFallback"} onToggle={toggle}>
          <AiFallbackSection />
        </Section>
        <Section id="notifications" title="Notifications" open={open === "notifications"} onToggle={toggle}>
          <NotificationsSection />
        </Section>
        <Section id="password" title="Security and passwords" open={open === "password"} onToggle={toggle}>
          <SecuritySection />
        </Section>
        {onOpenDevTools && (
          <Section id="devtools" title="Dev tools" open={open === "devtools"} onToggle={toggle}>
            <DevToolsSection onOpen={onOpenDevTools} />
          </Section>
        )}
      </div>
    </Panel>
  );
}

function Section({ id, title, open, onToggle, children }: { id: SectionId; title: string; open: boolean; onToggle: (id: SectionId) => void; children: ReactNode }) {
  return (
    <section className={styles.section} data-section={id}>
      <button type="button" className={styles.sectionHeader} aria-expanded={open} aria-controls={`settings-${id}`} onClick={() => onToggle(id)}>
        <span>{title}</span>
        <Icon name="chevronDown" size={18} strokeWidth={2.2} className={styles.chevron} />
      </button>
      {open && (
        <div id={`settings-${id}`} className={styles.sectionContent}>
          {children}
        </div>
      )}
    </section>
  );
}

function DisplaySection() {
  const { theme, currency, showDefaultAddress, defaultAddress, set } = useSettingsStore();
  const { allAccounts, wallets } = useCurrentAccount();
  const walletName = (address: string) => wallets.find((w) => w.accounts.some((a) => a.address === address))?.name ?? "";
  const chosen = allAccounts.find((a) => a.address.toLowerCase() === defaultAddress?.toLowerCase());
  const [error, setError] = useState("");

  // The saved values win over the screen's defaults, so what chat saved shows here.
  useEffect(() => {
    if (!api.hasLocalData()) return;
    let active = true;
    api
      .getPreferences()
      .then((saved) => {
        if (!active) return;
        set({ ...(saved.display_currency ? { currency: saved.display_currency } : {}), ...(api.defaultAccountAddress(saved) ? { defaultAddress: api.defaultAccountAddress(saved) } : {}) });
      })
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [set]);

  const save = (patch: Parameters<typeof set>[0], write: () => Promise<unknown>) => {
    setError("");
    set(patch);
    if (api.hasLocalData()) write().catch((e) => setError(errorText(e)));
  };

  return (
    <div className={styles.sectionBody}>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <SelectRow label="Theme" value={theme} onChange={(v) => set({ theme: v as Theme })} options={[["light", "Light"], ["dark", "Dark"], ["system", `Match my ${COMPUTER}`]]} />
      <SelectRow label="Currency" value={currency} onChange={(v) => save({ currency: v }, () => api.setCurrency(v))} options={[["USD", "USD"], ["INR", "INR"], ["EUR", "EUR"]]} />
      <div className={styles.plainBlock}>
        <span className={styles.rowLabel}>Show default address</span>
        <Fold summary="What is this?">
          <span className={styles.rowHelp}>Keep one account's address visible on your Home screen. Mittens also uses this account when you don't pick one.</span>
        </Fold>
        <div className={styles.inlineRow}>
          <Switch checked={showDefaultAddress} onChange={(v) => set({ showDefaultAddress: v })} label="Show default address" />
          <label className={styles.selectWrap}>
            <span className="visually-hidden">Default account</span>
            <select value={chosen?.address ?? ""} onChange={(e) => save({ defaultAddress: e.target.value }, () => api.setDefaultAccount(e.target.value))}>
              {!chosen && (
                <option value="" disabled>
                  Not set
                </option>
              )}
              {allAccounts.map((a) => (
                <option key={a.address} value={a.address}>
                  {a.name} in {walletName(a.address)} ({shortenAddress(a.address)})
                </option>
              ))}
            </select>
            <Icon name="chevronDown" size={14} strokeWidth={2.4} />
          </label>
        </div>
      </div>
    </div>
  );
}

/** The soft warnings on sends. Chat can only make them stricter; here they can also be loosened. */
function SafetySection() {
  const [saved, setSaved] = useState<api.SafetySettings | null>(null);
  const [limit, setLimit] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!api.hasLocalData()) return;
    let active = true;
    api
      .getSafety()
      .then((s) => {
        if (!active) return;
        setSaved(s);
        setLimit(s.warnAboveEth ?? "");
      })
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, []);

  if (!api.hasLocalData()) {
    return (
      <div className={styles.sectionBody}>
        <p className={styles.notice} role="status">
          Open the PAWS desktop app to change safety warnings.
        </p>
      </div>
    );
  }

  const toggle = (key: "always_full_address" | "warn_new_recipient", field: "alwaysFullAddress" | "warnNewRecipient", on: boolean) => {
    if (!saved) return;
    setError("");
    setNotice("");
    api
      .setSafetySwitch(key, on)
      .then(() => setSaved({ ...saved, [field]: on }))
      .catch((e) => setError(errorText(e)));
  };

  async function saveLimit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    try {
      if (!(await api.setWarnAbove(limit))) {
        setError("Enter an amount in ETH, e.g. 0.005.");
        return;
      }
      setSaved((s) => (s ? { ...s, warnAboveEth: limit.trim() } : s));
      setNotice(`Saved: you'll be warned on sends above ${limit.trim()} ETH.`);
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <div className={styles.sectionBody}>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className={styles.success} role="status">
          {notice}
        </p>
      )}
      <SwitchRow label="Warn me when I send to someone new" help="Addresses that aren't in your address book." checked={saved?.warnNewRecipient ?? false} onChange={(v) => toggle("warn_new_recipient", "warnNewRecipient", v)} />
      <SwitchRow label="Always show full addresses" help="Before you approve a send." checked={saved?.alwaysFullAddress ?? false} onChange={(v) => toggle("always_full_address", "alwaysFullAddress", v)} />
      <form className={styles.card} onSubmit={saveLimit}>
        <fieldset disabled={!saved} className={styles.fieldset}>
          <label className={styles.field}>
            <span>Warn me on sends above (ETH)</span>
            <input name="warn-above-eth" inputMode="decimal" placeholder="Not set" value={limit} autoComplete="off" onChange={(e) => setLimit(e.target.value)} />
          </label>
          <div className={styles.buttonRow}>
            <button type="submit" className={styles.primary}>
              Save limit
            </button>
          </div>
        </fieldset>
      </form>
    </div>
  );
}

function AgentSection() {
  const { askBeforeEveryPayment, set } = useSettingsStore();
  return (
    <div className={styles.sectionBody}>
      <SwitchRow label="Ask me before every payment" help="Mittens prepares payments; nothing is signed until you approve it." checked={askBeforeEveryPayment} onChange={(v) => set({ askBeforeEveryPayment: v })} />
      <OnlyContactsSwitch />
    </div>
  );
}

function AiFallbackSection() {
  const desktopAvailable = isTauri();
  return (
    <div className={styles.sectionBody}>
      <Fold summary="How the fallback works">
        <p className={styles.rowHelp}>
          {PHONE
            ? "Mittens answers with your own NEAR AI key, straight to NEAR AI over Tor (attested and end-to-end encrypted, but NEAR sees your account). When it can't answer, PAWS asks you before using your OpenRouter key (over Tor, no attestation or encryption; your question stays masked)."
            : "Mittens answers through the PAWS node, paid with your zkAPI note. When the note can't pay or the node is down, PAWS asks you before each fallback: first your own NEAR AI key (straight to NEAR AI over Tor, still attested and end-to-end encrypted, but NEAR sees your account), then your OpenRouter key (over Tor, no attestation or encryption; your question stays masked)."}{" "}
          The web search key is for the service you
          pick beside it (Tavily, Exa or Firecrawl); before a chat's first search Mittens asks whether to use it, a keyless service (less private, results
          may be malicious) or nothing. Keys are saved in your encrypted local data, given only to the sidecar, and never kept in browser storage.
        </p>
      </Fold>
      {!desktopAvailable ? (
        <p className={styles.notice} role="status">
          Open the PAWS desktop app to set your fallback API keys.
        </p>
      ) : (
        <>
          <FallbackKey {...NEAR_KEY} />
          <FallbackKey {...OPENROUTER_KEY} />
          <WebSearchKey />
        </>
      )}
    </div>
  );
}

interface FallbackKeyProps {
  name: string;
  label: string;
  placeholder: string;
  isSet: (s: LlmStatusView) => boolean;
  /** Saves the key ("" clears it); resolves with whether one is set now. */
  set: (key: string) => Promise<boolean>;
  /** Shown beside the label (the web search key's service picker). */
  aside?: ReactNode;
}
const NEAR_KEY: FallbackKeyProps = { name: "near-api-key", label: "NEAR AI API key", placeholder: "sk-...", isSet: (s) => Boolean(s.nearKeyConfigured), set: async (k) => (await setNearKey(k)).nearKeyConfigured };
const OPENROUTER_KEY: FallbackKeyProps = { name: "openrouter-api-key", label: "OpenRouter API key", placeholder: "sk-or-...", isSet: (s) => Boolean(s.openRouterKeyConfigured), set: async (k) => (await setOpenRouterKey(k)).openRouterKeyConfigured };

const KEYED = Object.keys(KEYED_LABELS) as KeyedProvider[];
const webKeyIsSet = (s: LlmStatusView) => Boolean(s.webSearchKey);

/** One web search key, for the service picked beside it; Mittens asks before each chat's first search which to use. */
function WebSearchKey() {
  const [provider, setProvider] = useState<KeyedProvider>("tavily");
  useEffect(() => {
    let active = true;
    getLlmStatus()
      .then((s) => {
        if (active && s.webSearchKey) setProvider(s.webSearchKey);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  return (
    <FallbackKey
      name="web-search-api-key"
      label="Web search key"
      placeholder={`${KEYED_LABELS[provider]} API key`}
      isSet={webKeyIsSet}
      set={async (k) => (await setWebSearchKey(provider, k)).webSearchKey !== null}
      aside={
        <span className={`${styles.selectWrap} ${styles.selectCompact}`}>
          <select aria-label="Web search service" value={provider} onChange={(e) => setProvider(e.target.value as KeyedProvider)}>
            {KEYED.map((p) => (
              <option key={p} value={p}>
                {KEYED_LABELS[p]}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" size={14} strokeWidth={2.4} />
        </span>
      }
    />
  );
}

function FallbackKey({ name, label, placeholder, isSet, set, aside }: FallbackKeyProps) {
  const [key, setKey] = useState("");
  // null until the sidecar has answered: a slow or failed check must not read as "Not set" (the key is saved in the profile).
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [checkFailed, setCheckFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    getLlmStatus()
      .then((s) => {
        if (active) setConfigured(isSet(s));
      })
      .catch((e: unknown) => {
        if (active) setCheckFailed(errorText(e) || "unknown error");
      });
    return () => {
      active = false;
    };
  }, [isSet]);

  async function apply(value: string, done: string, failed: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setConfigured(await set(value));
      setKey("");
      setNotice(done);
    } catch (e) {
      setError(`${failed} (${errorText(e)})`);
    } finally {
      setBusy(false);
    }
  }

  function save(e: FormEvent) {
    e.preventDefault();
    const trimmed = key.trim();
    if (!trimmed) {
      setError(`Enter your ${label}.`);
      setNotice("");
      return;
    }
    void apply(trimmed, `${label} saved.`, `Could not save the ${label}.`);
  }

  return (
    <form className={styles.card} onSubmit={save}>
      <div className={styles.inlineRow}>
        <span className={styles.rowLabel}>{label}</span>
        {aside}
        <span className={styles.rowHelp}>{configured === null ? (checkFailed ? "Couldn't check" : "Checking…") : configured ? "Configured" : "Not set"}</span>
      </div>
      {configured === null && checkFailed && (
        <p className={styles.error} role="alert">
          {checkFailed}
        </p>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className={styles.success} role="status">
          {notice}
        </p>
      )}
      <fieldset disabled={busy} className={styles.fieldset}>
        <label className={styles.field}>
          <span>API key</span>
          <input
            name={name}
            type="password"
            placeholder={placeholder}
            value={key}
            autoComplete="off"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        <div className={styles.buttonRow}>
          <button type="submit" className={styles.primary}>
            {busy ? "Saving…" : "Save key"}
          </button>
          {configured && (
            <button type="button" className={styles.secondary} onClick={() => void apply("", `${label} cleared.`, `Could not clear the ${label}.`)}>
              Clear key
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function DevToolsSection({ onOpen }: { onOpen: () => void }) {
  return (
    <div className={styles.sectionBody}>
      <div className={styles.row}>
        <span className={styles.rowText}>
          <span className={styles.rowLabel}>Dev tools</span>
          <span className={styles.rowHelp}>Manual wallet, send and swap tools for testing on Sepolia. Only in dev and test builds.</span>
        </span>
        <button type="button" className={styles.primarySmall} onClick={onOpen}>
          Open dev tools
        </button>
      </div>
    </div>
  );
}

function NotificationsSection() {
  const { notifications, set } = useSettingsStore();
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [tokenConfig, setTokenConfig] = useState<FollowedTokensConfig | null>(null);
  const [unlisted, setUnlisted] = useState<UnlistedTokenEntry[]>([]);
  const [tokenAddress, setTokenAddress] = useState("");
  const [tokenSymbol, setTokenSymbol] = useState("");
  const [tokenDecimals, setTokenDecimals] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    notificationApi.getPreferences().then(
      (p) => {
        if (!active || !p) return;
        setPrefs(p);
        set({ notifications: p.nativeEnabled });
      },
      () => {},
    );
    notificationApi.getFollowedTokens().then(
      (cfg) => {
        if (active) setTokenConfig(cfg);
      },
      () => {},
    );
    notificationApi.listUnlistedTokens().then(
      (items) => {
        if (active) setUnlisted(items);
      },
      () => {},
    );
    const stopTokens = onTokenRegistryUpdated(() => {
      if (!active) return;
      void notificationApi.getFollowedTokens().then((cfg) => active && setTokenConfig(cfg), () => {});
      void notificationApi.listUnlistedTokens().then((items) => active && setUnlisted(items), () => {});
    });
    return () => {
      active = false;
      stopTokens();
    };
  }, [set]);

  const toggle = (enabled: boolean) => {
    set({ notifications: enabled });
    if (!isTauri()) return;
    const base: NotificationPreferences = prefs ?? {
      nativeEnabled: enabled,
      transaction: true,
      receive: true,
      schedule: true,
      swap: true,
      security: true,
      price: true,
    };
    const next = { ...base, nativeEnabled: enabled };
    setPrefs(next);
    void notificationApi.updatePreferences(next).catch(() => {});
  };

  const followed = notificationApi.resolveFollowedTokens(SEPOLIA, tokenConfig);

  const handleFollowSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTokenError(null);
    const addr = tokenAddress.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
      setTokenError("Enter a valid 42-character ERC-20 contract address.");
      return;
    }
    const symCheck = validateTokenSymbol(tokenSymbol.trim() || null);
    if (!symCheck.ok) {
      setTokenError("Token symbol must be 1-16 letters, digits, '.', '_' or '-', starting with a letter.");
      return;
    }
    let decimals: number | null = null;
    if (tokenDecimals.trim() !== "") {
      const parsed = Number(tokenDecimals.trim());
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 36) {
        setTokenError("Decimals must be a whole number from 0 to 36.");
        return;
      }
      decimals = parsed;
    }
    setTokenBusy(true);
    try {
      const updated = await notificationApi.followToken(SEPOLIA, addr, symCheck.symbol, decimals);
      if (updated) setTokenConfig(updated);
      setUnlisted((prev) => prev.filter((x) => !(x.chainId === SEPOLIA && x.address.toLowerCase() === addr.toLowerCase())));
      setTokenAddress("");
      setTokenSymbol("");
      setTokenDecimals("");
    } catch (err) {
      setTokenError(errorText(err));
    } finally {
      setTokenBusy(false);
    }
  };

  const handleUnfollow = async (chainId: string, address: string) => {
    setTokenError(null);
    try {
      const updated = await notificationApi.unfollowToken(chainId, address);
      if (updated) setTokenConfig(updated);
    } catch (err) {
      setTokenError(errorText(err));
    }
  };

  const handleFollowUnlisted = async (entry: UnlistedTokenEntry) => {
    setTokenError(null);
    try {
      const symbol = entry.displayAsset.startsWith("0x") || entry.displayAsset === "token" ? null : entry.displayAsset;
      const updated = await notificationApi.followToken(entry.chainId, entry.address, symbol);
      if (updated) setTokenConfig(updated);
      setUnlisted((prev) => prev.filter((x) => !(x.chainId === entry.chainId && x.address === entry.address)));
    } catch (err) {
      setTokenError(errorText(err));
    }
  };

  const handleIgnoreUnlisted = async (entry: UnlistedTokenEntry) => {
    try {
      const next = await notificationApi.dismissUnlistedToken(entry.chainId, entry.address);
      setUnlisted(next);
    } catch {
      // ignore transient lock error
    }
  };

  return (
    <div className={styles.sectionBody}>
      <SwitchRow label="Notifications" help="Transactions, payment reminders and security alerts." checked={notifications} onChange={toggle} />
      <div className={styles.card}>
        <h3 className={styles.cardTitle}>Followed tokens (Sepolia)</h3>
        <p className={styles.help}>
          ETH and tokens in this list trigger receive alerts. Custom followed:{" "}
          {tokenConfig?.added.length ?? 0} / {MAX_FOLLOWED_TOKENS} (
          {Math.max(0, MAX_FOLLOWED_TOKENS - (tokenConfig?.added.length ?? 0))} remaining).
        </p>
        {followed.length === 0 ? (
          <p className={styles.notice}>No ERC-20 tokens followed right now. Only incoming ETH will notify.</p>
        ) : (
          <ul className={styles.tokenList}>
            {followed.map((token) => (
              <li key={`${token.chainId}:${token.address}`} className={styles.tokenRow}>
                <div className={styles.tokenMeta}>
                  <span className={styles.rowLabel}>
                    {token.symbol}
                    {token.name ? ` · ${token.name}` : ""}
                  </span>
                  <span className={styles.tokenSub} title={token.address}>
                    {shortenAddress(token.address)}
                    {token.decimals !== null ? ` · ${token.decimals} dec` : ""}
                    {token.source === "custom" ? " · Custom" : ""}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={() => void handleUnfollow(token.chainId, token.address)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className={styles.fieldset} onSubmit={(e) => void handleFollowSubmit(e)}>
          <label className={styles.field}>
            <span>Token contract address</span>
            <input
              type="text"
              placeholder="0x..."
              value={tokenAddress}
              onChange={(e) => setTokenAddress(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span>Symbol (optional)</span>
              <input
                type="text"
                placeholder="e.g. LINK"
                value={tokenSymbol}
                maxLength={16}
                onChange={(e) => setTokenSymbol(e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span>Decimals (optional)</span>
              <input
                type="number"
                min={0}
                max={36}
                placeholder="18"
                value={tokenDecimals}
                onChange={(e) => setTokenDecimals(e.target.value)}
              />
            </label>
          </div>
          {tokenError && <p className={styles.error}>{tokenError}</p>}
          <div className={styles.buttonRow}>
            <button type="submit" className={styles.primarySmall} disabled={tokenBusy}>
              {tokenBusy ? "Adding..." : "Follow token"}
            </button>
          </div>
        </form>
        {unlisted.length > 0 && (
          <div className={styles.tokenMutedBlock}>
            <p className={styles.rowLabel}>Muted unlisted tokens ({unlisted.length})</p>
            <ul className={styles.tokenList}>
              {unlisted.map((entry) => (
                <li key={`${entry.chainId}:${entry.address}`} className={styles.tokenRow}>
                  <div className={styles.tokenMeta}>
                    <span className={styles.rowLabel}>
                      {entry.lastAmount} {entry.displayAsset}
                    </span>
                    <span className={styles.tokenSub} title={entry.address}>
                      {shortenAddress(entry.address)}
                    </span>
                  </div>
                  <div className={styles.buttonRow}>
                    <button type="button" className={styles.secondary} onClick={() => void handleFollowUnlisted(entry)}>
                      Follow
                    </button>
                    <button type="button" className={styles.secondary} onClick={() => void handleIgnoreUnlisted(entry)}>
                      Ignore
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function SelectRow({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <label className={styles.row}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={styles.selectWrap}>
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          {options.map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" size={14} strokeWidth={2.4} />
      </span>
    </label>
  );
}

export function SwitchRow({ label, help, checked, onChange, disabled = false, privacy = false }: { label: string; help?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; privacy?: boolean }) {
  return (
    <div className={[styles.row, privacy ? styles.privacyRow : ""].filter(Boolean).join(" ")}>
      <span className={styles.rowText}>
        <span className={styles.rowLabel}>{label}</span>
        {help && <span className={styles.rowHelp}>{help}</span>}
      </span>
      <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </div>
  );
}

/** Indigo on/off pill (Figma), sized in u so it scales with the window. */
function Switch({ checked, onChange, label, disabled = false }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className={styles.switch} disabled={disabled} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}
