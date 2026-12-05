/** A shipped test build (PAWS_SHIP=1: build-scripts/linux/ship.sh): it keeps the dev tools and hides the PR badge. */
export const SHIP = Boolean(import.meta.env.VITE_PAWS_SHIP);

/** Settings → Dev tools, the paused turn's trace and the webview inspector: dev builds and shipped test builds. */
export const DEV_TOOLS = import.meta.env.DEV || SHIP;

/**
 * The agent's step-by-step trace (DevTrace, workers/devStages.ts) and its detailed errors: on in dev builds, shipped
 * test builds, and on the phone build, where a release APK is the only way to run the agent. TODO(frontend): remove
 * with devStages.ts.
 */
export const INSTALLER_STEPS = import.meta.env.VITE_PAWS_AGENT_STEPS === "1";
export const DEV_STEPS = DEV_TOOLS || INSTALLER_STEPS || Boolean(import.meta.env.VITE_PAWS_PHONE);
