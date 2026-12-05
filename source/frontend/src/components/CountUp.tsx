import { animate } from "motion/react";
import { useEffect, useRef, useState } from "react";

/** A formatted number ("1,234.56") that counts from its old value to the new one when it changes. Other text is shown as is. */
export function CountUp({ text }: { text: string }) {
  const [shown, setShown] = useState(text);
  const from = useRef<number | null>(null);
  useEffect(() => {
    const target = Number(text.replaceAll(",", ""));
    const decimals = text.split(".")[1]?.length ?? 0;
    const start = from.current;
    from.current = Number.isFinite(target) ? target : null;
    if (start === null || !Number.isFinite(target) || start === target || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setShown(text);
      return;
    }
    const controls = animate(start, target, {
      duration: 0.8,
      ease: "easeOut",
      onUpdate: (v) => setShown(v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })),
      onComplete: () => setShown(text),
    });
    return () => controls.stop();
  }, [text]);
  return <>{shown}</>;
}
