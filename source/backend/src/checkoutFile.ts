import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A file of the checkout, by its path from the repo root. A package (goal 261201-linux-ship) and the phone lay their
 * files out like a checkout under PAWS_REPO_ROOT (cli/paws/context.ts); there a path relative to the source file
 * points outside the bundle. Without PAWS_REPO_ROOT (a checkout) it is `nearSource`, as before.
 */
export function checkoutFile(fromRoot: string, nearSource: URL): URL {
  const root = process.env.PAWS_REPO_ROOT;
  return root ? pathToFileURL(join(root, fromRoot)) : nearSource;
}
