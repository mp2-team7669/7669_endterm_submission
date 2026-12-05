/** Figma exports in frontend/public/images, served at /images/. One name per asset so screens don't repeat file names. */
const at = (file: string) => `/images/${file}.svg`;

export const icons = {
  back: at("receive-back-arrow"),
  chevronRight: at("receive-paws-chevron-right-icon"),
  caretDown: at("receive-paws-bitcoin-icons-caret-down-filled"),
  copy: at("receive-paws-copy-ethereum-address"),
  search: at("receive-search-icon"),
  qr: at("receive-qr-icon"),
  menu: at("receive-boxicons-menu-left-filled"),
  swapArrows: at("swap-frame"),
};

/**
 * Mittens hugging the Ethereum crystal, 512×512 with a transparent background (the cream was cut out
 * and the blue glow kept as a soft halo). Same pose in both, so they can be swapped frame for frame.
 */
export const mittensKitten = "/images/mittens-kitten.webp";
export const mittensKittenExcited = "/images/mittens-kitten-excited.webp";
export const mittensDarkMode = "/images/mittens-dark-mode.webp";
export const mittensMaxPrivacy = "/images/mittens-max-privacy.webp";
export const mittensDarkModeExcited = "/images/mittens-dark-mode-excited.webp";
export const mittensMaxPrivacyExcited = "/images/mittens-max-privacy-excited.webp";

/** The six facets of the Ethereum crystal (Figma "Task4 / Crystal facets"), with their place in a 212×270 box. */
export const crystalFacets = [
  { src: at("swap-task-4-image-2-crystal-lightest-upper-left"), x: 0, y: 0 },
  { src: at("swap-task-4-image-2-crystal-light-upper-right"), x: 106, y: 0 },
  { src: at("swap-task-4-image-2-crystal-light-center-left"), x: 0, y: 59 },
  { src: at("swap-task-4-image-2-crystal-mid-center-right"), x: 106, y: 61 },
  { src: at("swap-task-4-image-2-crystal-lightest-lower-left"), x: 1, y: 140 },
  { src: at("swap-task-4-image-2-crystal-dark-lower-right"), x: 106, y: 140 },
] as const;
export const CRYSTAL_SIZE = { width: 212, height: 270 } as const;

/** Network marks, in the order the networks are listed in the app. */
export const networks = [
  { id: "ethereum", name: "Ethereum", logo: at("swap-token-logo-eth-mark") },
  { id: "arbitrum", name: "Arbitrum", logo: at("receive-network-logo-arbarb-mark") },
  { id: "optimism", name: "Optimism", logo: at("receive-network-logo-opop-mark") },
  { id: "base", name: "Base", logo: at("receive-network-logo-basebase-mark") },
  { id: "zksync", name: "zkSync Era", logo: at("receive-network-logo-zkzk-mark") },
  { id: "linea", name: "Linea", logo: at("receive-paws-network-logo-linea-network-mark") },
  { id: "scroll", name: "Scroll", logo: at("receive-paws-network-logo-scroll-network-mark") },
] as const;

/** App logos for the Connected apps screen (square images, shown cropped to a circle). */
export const appLogos = {
  uniswap: "/images/uniswap-logo.png",
  sushiswap: "/images/sushiswap-logo.svg",
  pancakeswap: "/images/pancakeswap-logo.svg",
};

export const tokenLogos = {
  ETH: at("swap-token-logo-eth-mark"),
  DAI: at("swap-token-logo-dai-mark"),
};
