// @pipeline zkapi-payment
/** Bottom-right note for Add funds, Withdraw, Terminate node, or Pay out running in the background (zkJob.ts). */
import { useEffect } from "react";
import { CornerToast } from "@/components/CornerToast";
import { useZkJobStore, type ZkJobKind } from "../zkJob";

const RUNNING: Record<ZkJobKind, { title: string; sub: string }> = {
  deposit: { title: "Adding funds to your AI balance…", sub: "Usually under a minute. You can keep using PAWS." },
  close: { title: "Withdrawing your AI balance…", sub: "An open conversation is settled first: up to 2 minutes. You can keep using PAWS." },
  escape: { title: "Terminating AI node…", sub: "Proving, signing, and waiting for the transaction. You can keep using PAWS." },
  finishEscape: { title: "Paying out your AI balance…", sub: "Signing and waiting for the transaction. You can keep using PAWS." },
};

const FAILED: Record<ZkJobKind, string> = {
  deposit: "Adding funds didn't go through",
  close: "Withdraw didn't go through",
  escape: "Terminate node didn't go through",
  finishEscape: "Pay out didn't go through",
};

export function ZkJobNotice() {
  const { running, ended, dismiss } = useZkJobStore();
  // A success closes itself; a failure stays until read.
  useEffect(() => {
    if (!ended?.ok) return;
    const t = setTimeout(dismiss, 8_000);
    return () => clearTimeout(t);
  }, [ended, dismiss]);

  if (!running && !ended) return null;
  const title = running ? RUNNING[running].title : ended?.ok ? ended.text : ended ? FAILED[ended.kind] : "";
  const sub = running ? RUNNING[running].sub : ended?.ok ? "" : ended?.text;
  return <CornerToast running={Boolean(running)} ok={ended?.ok} title={title} sub={sub} onDismiss={dismiss} />;
}
