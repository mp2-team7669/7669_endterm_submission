import { useLocation } from "react-router";
import { sideMenu } from "@/app/navigation";
import { motion, slidable } from "@/components/motion";
import { icons } from "@/lib/images";
import { square } from "@/lib/scale";
import styles from "./SideMenu.module.css";

export interface SideMenuSection {
  title: string;
  items: { label: string; onSelect: () => void }[];
}

interface SideMenuProps {
  sections: SideMenuSection[];
  onClose: () => void;
}

/** Push-in navigation column ("☰ Menu"), full height on the left of the page. */
export function SideMenu({ sections, onClose }: SideMenuProps) {
  const { pathname } = useLocation();
  // Items only carry a label; their route comes from the shared menu definition.
  const currentLabel = sideMenu.flatMap((s) => s.items).find((i) => i.path === pathname)?.label;
  return (
    <motion.nav className={styles.menu} aria-label="Main menu" initial={{ x: -24, opacity: 0 }} animate={{ x: 0, opacity: 1 }} transition={{ duration: 0.25, ease: "easeOut" }}>
      <div className={styles.header}>
        <button type="button" className={styles.toggle} onClick={onClose} aria-label="Close menu" aria-expanded="true">
          <img src={icons.menu} alt="" width={28} height={28} style={square(28)} draggable={false} />
        </button>
        <span className={styles.heading}>Menu</span>
      </div>
      <div className={styles.sections}>
        {sections.map((section) => (
          <section key={section.title} className={styles.section}>
            <h2 className={styles.sectionTitle}>{section.title}</h2>
            <ul className={styles.items}>
              {section.items.map((item) => (
                <li key={item.label}>
                  <motion.button
                    type="button"
                    {...slidable}
                    className={item.label === currentLabel ? `${styles.item} ${styles.current}` : styles.item}
                    aria-current={item.label === currentLabel ? "page" : undefined}
                    onClick={item.onSelect}
                  >
                    {item.label}
                  </motion.button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </motion.nav>
  );
}
