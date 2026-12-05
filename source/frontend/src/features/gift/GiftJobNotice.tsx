/** Bottom-right note for first-time gift account setup or gift payment approval running in the background (giftJob.ts). */
import { useEffect } from "react";
import { CornerToast } from "@/components/CornerToast";
import { useGiftJobStore } from "./giftJob";

const RUNNING = {
  recheck: {
    title: "Setting up your gift account…",
    sub: "Checking past gift accounts on chain. You can keep using PAWS.",
  },
  fund: {
    title: "Approving gift payment…",
    sub: "Creating your one-time gift and copying the link. You can keep using PAWS.",
  },
};

export function GiftJobNotice() {
  const { running, ended, dismiss } = useGiftJobStore();
  // A success closes itself; a failure stays until read.
  useEffect(() => {
    if (!ended?.ok) return;
    const t = setTimeout(dismiss, 8_000);
    return () => clearTimeout(t);
  }, [ended, dismiss]);

  if (!running && !ended) return null;
  const title = running
    ? RUNNING[running].title
    : ended?.ok
      ? ended.text
      : ended?.kind === "recheck"
        ? "Gift account setup didn't finish"
        : "Gift payment didn't go through";
  const sub = running ? RUNNING[running].sub : ended?.ok ? "" : ended?.text;
  return <CornerToast running={Boolean(running)} ok={ended?.ok} title={title} sub={sub} onDismiss={dismiss} />;
}
