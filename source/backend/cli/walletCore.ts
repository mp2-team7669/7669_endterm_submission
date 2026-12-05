/**
 * The wallet core for the standalone CLIs (`pnpm wallet send`, `pnpm paws sign`): the app's own Rust
 * signer, run as the paws-storage helper (frontend/src-tauri/src/storage_cli.rs `wallet.signSend`).
 * It signs a prepared transfer with the PIN for that one signature, after the wallet's spending
 * policy, using the wallet file inside the unlocked device profile. The caller checks the signed
 * bytes with tx/sign.ts acceptSignedTransfer before broadcasting.
 */
import { existsSync } from "node:fs";
import type { Address, Hex } from "viem";
import type { PolicyFields } from "../src/tx/approvals";
import type { PreparedTransfer } from "../src/tx/send";
import type { ReviewExpectation_Deserialize as ReviewExpectation, SigningReview_Serialize as SigningReview } from "../src/platform/bindings";
import { BUILD_COMMAND, DEVICE_LOGIN_ID, LocalData, profilesDir, storageBinary } from "./harness/storage";

export interface WalletView {
  name: string;
  kind: "mnemonic" | "privateKey";
  accounts: { index: number; name: string; address: string; derivationPath: string }[];
}

export type WalletAccount = WalletView["accounts"][number];

export interface WalletCore {
  call: LocalData["call"];
  /** Opens the wallet with its PIN and returns its public accounts. */
  accounts(wallet: string, pin: string): Promise<WalletAccount[]>;
  /** Reviews `prepared` in Rust and stores the signable bytes under `review.digest` for 2 minutes. */
  reviewTransfer?(wallet: string, prepared: PreparedTransfer, expected?: ReviewExpectation): Promise<SigningReview>;
  /** The signed bytes of `prepared`, signed with `pin` (used for this signature only). */
  signTransfer(wallet: string, pin: string, prepared: PreparedTransfer, reviewedDigest?: string): Promise<Hex>;
  /**
   * The CLI's transfer-policy approval (EIP-191) by the wallet's account `from`, opened with `pin`.
   * The wallet core builds the signed text itself from these fields (tx/approvals.ts policyApprovalMessage).
   */
  signTransferPolicy(wallet: string, pin: string, from: Address, policy: PolicyFields): Promise<Hex>;
  /** Locks local data and ends the helper. */
  close(): Promise<void>;
}

/**
 * Opens the wallet core. Local data must exist (set the device password in the app or `pnpm harness`
 * first); if it is locked, the device password is asked with `askHidden`.
 */
export async function openWalletCore(askHidden: (question: string) => Promise<string>, discover = false): Promise<WalletCore> {
  if (!existsSync(storageBinary())) throw new Error(`The wallet core helper isn't built. Build it in frontend/src-tauri: ${BUILD_COMMAND}`);
  const data = new LocalData(storageBinary(), profilesDir());
  try {
    if (!discover) {
      const s = await data.status();
      if (s.profileExists === false) throw new Error("There is no local data on this computer yet. Set the device password in the PAWS app (or pnpm harness) first.");
      if (!s.unlocked) await data.call("unlock", { id: DEVICE_LOGIN_ID, password: await askHidden("Device password: ") });
    }
  } catch (e) {
    await data.stop();
    throw e;
  }
  return {
    call: (method, params) => data.call(method, params),
    async accounts(wallet, pin) {
      const { accounts } = await data.call<WalletView>("wallet.unlock", { name: wallet, passphrase: pin });
      return accounts;
    },
    async reviewTransfer(wallet, p, expected) {
      return data.call<SigningReview>("wallet.reviewSend", {
        wallet,
        unsigned: p.unsignedSerialized,
        approvalId: p.approvalId,
        from: p.from,
        expiresAt: p.expiresAt,
        purpose: "send",
        ...(expected ? { expected } : {}),
      });
    },
    async signTransfer(wallet, pin, p, reviewedDigest) {
      let digest = reviewedDigest;
      if (!digest) {
        const rev = await data.call<SigningReview>("wallet.reviewSend", {
          wallet,
          unsigned: p.unsignedSerialized,
          approvalId: p.approvalId,
          from: p.from,
          expiresAt: p.expiresAt,
          purpose: "send",
        });
        if (!rev.signable) throw new Error(rev.blockReasons[0] ?? "Blocked by wallet review.");
        digest = rev.digest;
      }
      const r = await data.call<{ raw: Hex }>("wallet.signSend", { wallet, pin, digest, purpose: "send" });
      return r.raw;
    },
    async signTransferPolicy(wallet, pin, from, policy) {
      const { allowedChainIds, maxValueEth, allowContractCalls, maxLlmRetries } = policy;
      const r = await data.call<{ signature: Hex }>("wallet.signTransferPolicy", { wallet, pin, from, policy: { allowedChainIds, maxValueEth, allowContractCalls, maxLlmRetries } });
      return r.signature;
    },
    close: () => data.stop(),
  };
}
