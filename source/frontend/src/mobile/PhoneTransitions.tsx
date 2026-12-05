// @pipeline ui
// Every phone screen comes in with a short slide and fade: from the right going forward, from the left going back.
// Home's tabs and the Menu (which slides over Home itself) count as one screen, so switching between them doesn't replay it.
// Onboarding counts as one screen too: a new key remounts its layout, whose SecretsProvider then drops the words shown on
// one step (or the phrase typed on one step) before the next step can check or use them.
import { useLocation, useNavigationType, useOutlet } from "react-router";
import { motion } from "@/components/motion";

const screenOf = (path: string) => (path.startsWith("/m/home/") || path === "/m/menu" ? "home" : path.startsWith("/onboarding/") ? "onboarding" : path);

export function PhoneTransitions() {
  const { pathname } = useLocation();
  const back = useNavigationType() === "POP";
  const outlet = useOutlet();
  return (
    <motion.div
      key={screenOf(pathname)}
      initial={{ opacity: 0, x: back ? -24 : 24 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
      // Settled at x 0 the transform is dropped, so fixed-position children (sheets, the camera) place against the screen again.
      style={{ minHeight: "100%" }}
    >
      {outlet}
    </motion.div>
  );
}
