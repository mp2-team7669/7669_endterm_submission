/** The phone build (Android): vite.config.ts sets VITE_PAWS_PHONE. */
export const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

/** No zkAPI route (AI credits): the phone (no Node 22+ process, tor or native 2PC helpers to spawn) and, for now,
 * Windows, where the PAWS node's route doesn't work yet. Those start on the user's own NEAR AI key instead. */
export const NO_ZKAPI = PHONE || (typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent));

/** What the user's machine is called in the UI: "computer" on desktop, "device" on the phone. */
export const COMPUTER = PHONE ? "device" : "computer";
