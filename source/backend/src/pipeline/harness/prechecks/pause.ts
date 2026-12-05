/** Every write intent: the app's emergency stop is off. Unknown (null) is left to the sidecar, which refuses while paused. */
import { issue } from "./facts";
import type { Check } from "./types";

export const pauseCheck: Check = {
  name: "pause",
  run({ chain }) {
    return chain.paused === true
      ? { hard: [issue("app.paused", "The emergency stop is on, so sends and swaps are paused. Turn it off first, then ask again.")] }
      : {};
  },
};
