// @pipeline ui
// The phone's ☰ menu: a sheet that slides in from the left over Home, one scrolling list of every phone page, grouped as
// the desktop side menu is (app/navigation.ts sideMenu). Closing slides it out before leaving the route.
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { AnimatePresence, motion } from "motion/react";
import { Icon } from "@/components/Icon";
import { useWalletUiStore } from "@/store/walletUiStore";
import { MENU_PAGES, MENU_SECTIONS } from "./pages";
import styles from "./PhoneMenu.module.css";

const HOME = "/m/home/mittens";
const sheet = { type: "spring", stiffness: 420, damping: 40 } as const;

export function PhoneMenu() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // Where to go once the sheet has slid out: Home (closed) or the page a row opens.
  const [leavingTo, setLeavingTo] = useState<string | null>(null);
  const { isReal, wallets, selectedAddress } = useWalletUiStore();
  // Only a wallet opened with its PIN this session; public names and the address only.
  const accounts = (isReal ? wallets.filter((w) => w.opened && !w.accountsHidden) : []).flatMap((w) => w.accounts.map((a) => ({ wallet: w.name, ...a })));
  const account = accounts.find((a) => a.address === selectedAddress) ?? accounts[0];

  return (
    <AnimatePresence onExitComplete={() => leavingTo && navigate(leavingTo)}>
      {leavingTo === null && (
        <div className={styles.layer} key="menu">
          <motion.button
            type="button"
            aria-label="Close menu"
            className={styles.backdrop}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={() => setLeavingTo(HOME)}
          />
          <motion.nav aria-label="Menu" className={styles.sheet} initial={{ x: "-100%" }} animate={{ x: 0 }} exit={{ x: "-100%" }} transition={sheet}>
            <header className={styles.header}>
              <h1 className={styles.title}>Menu</h1>
              <button type="button" className={styles.close} aria-label="Close menu" onClick={() => setLeavingTo(HOME)}>
                <Icon name="close" size={22} strokeWidth={2.2} />
              </button>
            </header>
            {account && (
              <button type="button" className={styles.account} onClick={() => setLeavingTo("/m/accounts")}>
                <span className={styles.avatar} aria-hidden="true">
                  {account.name.slice(0, 1).toUpperCase()}
                </span>
                <span className={styles.accountText}>
                  <span className={styles.accountName}>{account.name}</span>
                  <span className={styles.accountWallet}>
                    {account.wallet} · {account.address.slice(0, 6)}…{account.address.slice(-4)}
                  </span>
                </span>
                <Icon name="chevronRight" size={20} />
              </button>
            )}
            <div className={styles.list}>
              {MENU_SECTIONS.map((section, s) => (
                <section key={section} className={styles.section} aria-label={section}>
                  <h2 className={styles.sectionTitle}>{section}</h2>
                  {MENU_PAGES.filter((p) => p.section === section).map((page, i) => (
                    <motion.a
                      key={page.path}
                      href={`#${page.path}`}
                      aria-label={page.label}
                      aria-current={pathname === page.path ? "page" : undefined}
                      className={styles.row}
                      initial={{ opacity: 0, x: -16 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ duration: 0.22, ease: "easeOut", delay: 0.06 + s * 0.03 + i * 0.02 }}
                      whileTap={{ scale: 0.98 }}
                      onClick={(e) => {
                        e.preventDefault();
                        setLeavingTo(page.path);
                      }}
                    >
                      <span className={styles.rowIcon}>
                        <Icon name={page.icon} size={20} strokeWidth={2} />
                      </span>
                      <span className={styles.rowLabel}>{page.label}</span>
                      <Icon name="chevronRight" size={18} className={styles.chevron} />
                    </motion.a>
                  ))}
                </section>
              ))}
              <p className={styles.build}>PAWS · Sepolia test network</p>
            </div>
          </motion.nav>
        </div>
      )}
    </AnimatePresence>
  );
}
