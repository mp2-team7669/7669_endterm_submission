import type { MockNft } from "../mockData";
import styles from "./NftGrid.module.css";

/** NFT cards: generated art, name, collection. Empty state when the account owns none. */
export function NftGrid({ nfts }: { nfts: MockNft[] }) {
  if (nfts.length === 0) {
    return (
      <div className={styles.empty}>
        <p className={styles.emptyTitle}>No NFTs yet</p>
        <p className={styles.emptyBody}>NFTs you own on this account will show up here.</p>
      </div>
    );
  }

  return (
    <ul className={styles.grid}>
      {nfts.map((n) => (
        <li key={n.id} className={styles.card}>
          <NftArt art={n.art} />
          <span className={styles.name}>{n.name}</span>
          <span className={styles.collection}>{n.collection}</span>
        </li>
      ))}
    </ul>
  );
}

/** Placeholder art in the style of the Figma cards: a circle with a tilted rounded tile over its corner. */
function NftArt({ art }: { art: MockNft["art"] }) {
  return (
    <svg className={styles.art} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <rect width="100" height="100" rx="10" fill={art.bg} />
      <circle cx="42" cy="42" r="28" fill={art.circle} />
      <rect x="50" y="52" width="38" height="38" rx="7" fill={art.tile} transform="rotate(-14 69 71)" />
    </svg>
  );
}
