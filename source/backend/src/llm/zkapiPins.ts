// @pipeline zkapi-payment
/**
 * ZKRoutstr protocol v1's pins (ZKRoutstr-API/protocol/pins.json) as Node checks the node's offer and receipts against
 * them. Rust compiles the same file in and checks it against the trusted deployment (src-tauri/src/zkapi/pins.rs);
 * this side only needs the terms. Loaded on first use; a checkout without the file (the phone) has no zkAPI.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { checkoutFile } from "../checkoutFile";
import type { Terms } from "./zkapiBilling";

const Pins = z.looseObject({
  protocol: z.literal(1),
  sepolia: z.looseObject({ vault: z.string().regex(/^0x[0-9a-fA-F]{40}$/), proof_adapter: z.string().regex(/^0x[0-9a-fA-F]{40}$/), deployment_id: z.string(), trusted_deployment_sha256: z.string().regex(/^[0-9a-f]{64}$/), node_pubkey: z.string().regex(/^[0-9a-f]{64}$/) }),
  peg: z.looseObject({ gwei_per_1k_in: z.number().int(), gwei_per_1k_out: z.number().int(), session_fee_gwei: z.number().int() }),
  connection: z.looseObject({ prompt_margin_tokens: z.number().int(), max_connection_s: z.number().int(), max_tokens_cap: z.number().int() }),
});

export interface ZkPins {
  nodePubkey: string;
  /** The vault on Sepolia: the only contract internal.network.read's zkapiVault reads. */
  vault: string;
  /** The proof adapter: its runtime code is a pin check (protocol v1 §4). */
  proofAdapter: string;
  deploymentId: string;
  deploymentSha256: string;
  terms: Terms;
  maxConnectionS: number;
  maxTokensCap: number;
}

/** The protocol's reserve margin (§3: 16); not in pins.json, required of the offer. */
export const RESERVE_MARGIN_TOKENS = 16;

export function parseZkPins(text: string): ZkPins {
  const p = Pins.parse(JSON.parse(text));
  return {
    nodePubkey: p.sepolia.node_pubkey,
    vault: p.sepolia.vault,
    proofAdapter: p.sepolia.proof_adapter,
    deploymentId: p.sepolia.deployment_id,
    deploymentSha256: p.sepolia.trusted_deployment_sha256,
    terms: {
      gweiPer1kIn: p.peg.gwei_per_1k_in,
      gweiPer1kOut: p.peg.gwei_per_1k_out,
      sessionFeeGwei: p.peg.session_fee_gwei,
      reserveMarginTokens: RESERVE_MARGIN_TOKENS,
      promptMarginTokens: p.connection.prompt_margin_tokens,
    },
    maxConnectionS: p.connection.max_connection_s,
    maxTokensCap: p.connection.max_tokens_cap,
  };
}

let cached: ZkPins | null | undefined;
/** The checkout's pins, or null when there are none (then no note pays the node route). */
export function zkPins(): ZkPins | null {
  if (cached !== undefined) return cached;
  try {
    cached = parseZkPins(readFileSync(checkoutFile("ZKRoutstr-API/protocol/pins.json", new URL("../../../ZKRoutstr-API/protocol/pins.json", import.meta.url)), "utf8"));
  } catch {
    cached = null;
  }
  return cached;
}
