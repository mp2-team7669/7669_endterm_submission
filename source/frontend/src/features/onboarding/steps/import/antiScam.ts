import { COMPUTER } from "@/lib/phone";
/** The checks the user ticks before entering a secret to import (Figma: Import / 02 Enter phrase). */
export const ANTI_SCAM_CHECKS = [
  "These words are mine. Nobody sent them to me.",
  `I'm only typing them here, on my own ${COMPUTER}.`,
  "I know Mittens will never ask for them.",
];

export const ANTI_SCAM_TIP = "If anyone asked you for these words, stop. It's a scam.";
