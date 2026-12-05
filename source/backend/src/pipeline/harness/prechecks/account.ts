/** Every write intent: a wallet and account are selected in the UI (the model never picks who pays). */
import { issue } from "./facts";
import type { Check } from "./types";

export const accountCheck: Check = {
  name: "account",
  run({ ctx }) {
    return ctx ? {} : { hard: [issue("account.not_selected", "Choose a wallet and account first, then ask again.")] };
  },
};
