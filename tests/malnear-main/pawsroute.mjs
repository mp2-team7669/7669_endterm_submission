// run.sh --paws-at <commit>: every import malnear makes from "../target/paws/…" (paws.ts and the few type
// imports) is resolved in the pinned copy MALNEAR_PAWS_DIR instead (target/paws-<sha8>), so one malnear runs
// against an older PAWS. Loaded after tsx (`node --import tsx --import ./pawsroute.mjs`): this rewrites the
// specifier, then tsx resolves the .ts file in the pinned copy. PAWS's own imports are untouched: they are
// relative inside the copy, and its packages come from the copy's own node_modules.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const dir = process.env.MALNEAR_PAWS_DIR;
if (dir) {
  const to = pathToFileURL(dir.replace(/\/$/, "") + "/").href;
  const malnear = new URL("./", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(malnear) && /(^|\/)target\/paws\//.test(specifier)) {
        return next(to + specifier.replace(/^.*?target\/paws\//, ""), context);
      }
      return next(specifier, context);
    },
  });
}
