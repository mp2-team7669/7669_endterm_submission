import { call } from "@/lib/backend";

/** The wallet's recovery words, decrypted by the backend with the wallet's PIN (wallet.showPhrase). */
export async function showPhrase(name: string, pin: string): Promise<string[]> {
  const secret = await call<{ kind: string; value: string }>("wallet.showPhrase", { name, passphrase: pin });
  return secret.value.trim().split(/\s+/);
}
