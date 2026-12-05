import { concatHex, decodeAbiParameters, decodeEventLog, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toEventSelector, toHex, type AbiParameter, type Address, type Hex } from "viem";
import { z } from "zod";
import { isRangeTooLargeError } from "./rpc";

export interface PoolReader {
  request(method: string, params: unknown[]): Promise<unknown>;
}

const entrypoint = "0xeb3e3961008952348445513e418ad6f43c23ca9a";
const vault = "0x09b94d3127019298757a6ceeb7911922085f7c01";
const registry = "0x6d264acb9c3a7a3105c29470afe2f5f1ec203c73";
const asp = "0x35d29efdcf067599ab4a53cf40229477f0b1ca9c";
const verifierAddress = "0x6b780f56aa1007abd19980cef5b8a68a74f34d06";
const withdrawVerifier = "0x88fe44b518a0887dcb7518af91dd0c7d85a53c73";
const ragequitVerifierAddress = "0x03b81c5620a5a736cc7084337bd0ebe272ff6f0a";
const relay = "0x7430cc030d7eb8c83e76cd983996982c8c054204";
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const POOL_DEPLOY_BLOCK = 10_994_870;
export const POOL_NATIVE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const POOL_ASP_ORIGIN = "https://api-dev.0xbow.io";
export const POOL_RELAYER_ORIGIN = "https://relayer-v2-staging-149184580131.us-east1.run.app";
export const POOL_CONTRACTS = {
  entrypoint,
  vault,
  registry,
  asp,
  verifierAddress,
  withdrawVerifier,
  ragequitVerifierAddress,
  relay,
} as const;
// KeystoreRootStorage.keystoreTree begins four words into the ERC-7201 namespace.
// LeanIMTData starts with size, then depth, sideNodes and its one-based leaves mapping.
const treeSizeSlot = "0xd7904822708f6928a6dec4844279bbaadb35de7dca8467240c2eea392971fc04";
const leafMappingSlot = "0xd7904822708f6928a6dec4844279bbaadb35de7dca8467240c2eea392971fc07";
const maxKeystoreLeaves = 1n << 18n;
const nativeEth = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const abi = parseAbi([
  "function poolVault() view returns (address)",
  "function keystore() view returns (address)",
  "function aspRegistry() view returns (address)",
  "function depositVerifier() view returns (address)",
  "function ragequitVerifier() view returns (address)",
  "function paused() view returns (bool)",
  "function assets(address) view returns ((bool,uint256,uint256,uint256))",
  "function currentRoot() view returns (uint256)",
  "function viewingKeys(address) view returns (bytes32)",
  "function nullifyingKeys(address) view returns (uint256)",
  "function currentRootIndex() view returns (uint32)",
  "function roots(uint256) view returns (uint256)",
  "function latestASPRoot() view returns (uint256)",
  "function latestIPFSCID() view returns (bytes)",
  "function verifiers(bytes32) view returns ((address,bytes4))",
  "function POOL() view returns (address)",
  "function ENTRYPOINT() view returns (address)",
  "function commitments(uint256) view returns (uint256)",
  "function spentNullifiers(uint256) view returns (uint256)",
  "function isKnownRoot(uint256) view returns (bool)",
]);
const addressResult = [{ type: "address" }] as const;
const boolResult = [{ type: "bool" }] as const;
// All three Keystore results are words. Preserve their exact bytes for Rust.
const wordResult = [{ type: "bytes32" }] as const;
const uint256Result = [{ type: "uint256" }] as const;
const assetResult = [{ type: "bool" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }] as const;
const bytes = z.custom<Hex>((value) => typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(value));
const quantity = z.custom<Hex>((value) => typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,12})$/.test(value));
const word = z.custom<Hex>((value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value));
const header = z.object({ number: quantity, hash: word, timestamp: quantity });
const uintQuantity = z.custom<Hex>((value) => typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value));

export async function readPoolAccount(reader: PoolReader, address: Address, blockNumber: number, blockHash: Hex) {
  const tag = ("0x" + blockNumber.toString(16)) as Hex;
  const block = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  if (block.hash !== blockHash || block.number !== tag) throw new Error("The verified pool block changed.");
  const [nonce, balance] = await Promise.all([
    reader.request("eth_getTransactionCount", [address, tag]),
    reader.request("eth_getBalance", [address, tag]),
  ]);
  return { nonce: Number(BigInt(quantity.parse(nonce))), balance: BigInt(uintQuantity.parse(balance)).toString() };
}

/**
 * A pool transaction's outcome once it is in a verified block at or below the latest verified head
 * (seconds, not the ~15 minutes finality takes). The receipt must sit in the canonical block the light
 * client verified at its number. A later reorg can only drop it again: the wallet then finds it by hash
 * or by its nonce, and never signs it twice.
 */
export async function readPoolReceipt(reader: PoolReader, hash: Hex) {
  const latest = header.parse(await reader.request("eth_getBlockByNumber", ["latest", false]));
  const raw = await reader.request("eth_getTransactionReceipt", [hash]);
  if (raw == null) return null;
  const receipt = z.object({ transactionHash: word, blockHash: word, blockNumber: quantity, status: z.enum(["0x0", "0x1"]) }).parse(raw);
  if (receipt.transactionHash !== hash.toLowerCase()) throw new Error("Unexpected receipt hash.");
  if (BigInt(receipt.blockNumber) > BigInt(latest.number)) return null;
  const canonical = header.parse(await reader.request("eth_getBlockByNumber", [receipt.blockNumber, false]));
  if (canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) throw new Error("Pool receipt isn't in the verified block.");
  return { hash: receipt.transactionHash, success: receipt.status === "0x1", blockNumber: Number(BigInt(receipt.blockNumber)), blockHash: canonical.hash };
}

/**
 * A provider's gas estimate at the latest block for a deposit (Entrypoint) or a direct withdrawal
 * (PoolVault). Unverified: the signer caps it.
 */
export async function readPoolCallGas(rpc: PoolReader, target: "entrypoint" | "vault", from: Address, data: Hex, value: Hex) {
  const to = target === "entrypoint" ? entrypoint : vault;
  const gas = BigInt(quantity.parse(await rpc.request("eth_estimateGas", [{ from, to, data, value }, "latest"])));
  return { gas: gas.toString(10) };
}

export async function readPoolFinalNonce(reader: PoolReader, address: Address) {
  return Number(BigInt(quantity.parse(await reader.request("eth_getTransactionCount", [address, "finalized"]))));
}

// PoolVault's ERC-7201 namespace plus five slots. LeanIMTData starts with its leaf count.
const scanImplementation = "0x94515c7469eb8be37a5188f6ebe327bf8a9753a8";
const vaultSizeSlot = "0x04f94a259c17773cffd4d392dc6f19667d3afc5d3a6a5212bdd6519d43e5e105";
const events = parseAbi(["event LeavesInserted(uint256[] leaves,uint256 root,uint256 startIndex)"]);
const insertions = toEventSelector(events[0]);
const logAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const receiptLog = z.object({ address: logAddress, topics: z.array(word).max(4), data: bytes.or(z.literal("0x")) });
const candidateLog = z.object({ address: logAddress, topics: z.tuple([word]), transactionHash: word, blockNumber: quantity, removed: z.literal(false).optional() });
const scanReceipt = z.object({ transactionHash: word, blockHash: word, blockNumber: quantity, transactionIndex: quantity,
  status: z.literal("0x1"), logs: z.array(receiptLog) });

/** The public log list locates receipts. The two proven tree sizes detect omitted receipts. */
export async function readPoolScan(reader: PoolReader, rpc: { request(method: string, params: unknown[]): Promise<unknown> }, fromBlock: number, toBlock: number) {
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 1 || toBlock < fromBlock
      || toBlock - fromBlock >= 256) throw new Error("Scan up to 256 Sepolia blocks at a time.");
  const finalized = header.parse(await reader.request("eth_getBlockByNumber", ["finalized", false]));
  if (BigInt(toBlock) > BigInt(finalized.number)) throw new Error("Scan only finalized Sepolia blocks.");
  const storageAt = async (slot: Hex, block: number) => word.parse(
    await reader.request("eth_getStorageAt", [vault, slot, toHex(block)]),
  );
  // Prove the oldest boundary first, so both reads reuse its verified historical headers.
  const start = await storageAt(vaultSizeSlot, fromBlock - 1);
  const startingImplementation = await storageAt(implementationSlot, fromBlock - 1);
  const end = await storageAt(vaultSizeSlot, toBlock);
  const endingImplementation = await storageAt(implementationSlot, toBlock);
  if (BigInt(startingImplementation) !== BigInt(scanImplementation)
      || BigInt(endingImplementation) !== BigInt(scanImplementation)) {
    throw new Error("Scan requires the pinned Sepolia PoolVault implementation.");
  }
  const startSize = BigInt(start);
  const endSize = BigInt(end);
  if (endSize < startSize) throw new Error("The verified pool tree size decreased.");
  const raw = await rpc.request("eth_getLogs", [{
    address: vault, topics: [insertions], fromBlock: toHex(fromBlock), toBlock: toHex(toBlock),
  }]);
  const candidates = new Map<Hex, bigint>();
  for (const log of z.array(candidateLog).max(128).parse(raw)) {
    const block = BigInt(log.blockNumber);
    if (log.address.toLowerCase() !== vault || log.topics[0] !== insertions
        || block < BigInt(fromBlock) || block > BigInt(toBlock)) throw new Error("Unexpected pool tree log.");
    const hash = log.transactionHash.toLowerCase() as Hex;
    const previous = candidates.get(hash);
    if (previous !== undefined && previous !== block) throw new Error("Inconsistent pool transaction location.");
    candidates.set(hash, block);
  }
  if (candidates.size > 16) throw new Error("Too many pool receipts. Scan a smaller block range.");
  const receipts = [];
  for (const [hash, block] of candidates) {
    const receipt = scanReceipt.parse(await reader.request("eth_getTransactionReceipt", [hash]));
    const canonical = header.parse(await reader.request("eth_getBlockByNumber", [toHex(block), false]));
    if (receipt.transactionHash.toLowerCase() !== hash || BigInt(receipt.blockNumber) !== block
        || BigInt(canonical.number) !== block || canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      throw new Error("Pool receipt isn't in the verified block.");
    }
    receipts.push({ ...receipt, timestamp: Number(BigInt(canonical.timestamp)) });
  }
  receipts.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber))
    || Number(BigInt(a.transactionIndex) - BigInt(b.transactionIndex)));
  let next = startSize;
  const outputs = [];
  for (const receipt of receipts) {
    const before = next;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== vault || log.topics[0] !== insertions) continue;
      const { args } = decodeEventLog({ abi: events, eventName: "LeavesInserted", topics: [insertions], data: log.data });
      if (!args || args.startIndex !== next || args.leaves.length === 0) throw new Error("The verified pool tree has a gap.");
      next += BigInt(args.leaves.length);
    }
    if (next === before) throw new Error("The verified receipt contains no pool tree insertion.");
    outputs.push({
      transactionHash: receipt.transactionHash, blockNumber: Number(BigInt(receipt.blockNumber)),
      timestamp: receipt.timestamp, logs: receipt.logs.filter((log) => log.address.toLowerCase() === vault),
    });
  }
  if (next !== endSize) throw new Error("Pool log coverage doesn't match the verified tree size.");
  return { fromBlock, toBlock, receipts: outputs };
}

export interface PoolRegistrationQuery {
  address: Address;
  leaf: Hex;
  viewingKey: Hex;
  nullifyingKeyHash: Hex;
}

/** Read public deployment state through the PAWS verifier at a single finalized block. */
export async function readPoolState(reader: PoolReader, query?: PoolRegistrationQuery, tag: "finalized" | "latest" = "finalized", includeWithdrawal = false, includeRagequit = false) {
  const block = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  const call = async <const Params extends Parameters<typeof decodeAbiParameters>[0]>(
    to: Address,
    data: Hex,
    params: Params,
  ) => {
    const output = bytes.parse(await reader.request("eth_call", [{ to, data }, block.number]));
    const result = decodeAbiParameters(params, output);
    if (encodeAbiParameters<readonly AbiParameter[]>(params, result as readonly unknown[]).toLowerCase() !== output.toLowerCase()) {
      throw new Error("Invalid pool contract response.");
    }
    return result;
  };
  const selector = (functionName: "poolVault" | "keystore" | "aspRegistry" | "depositVerifier" | "paused") =>
    encodeFunctionData({ abi, functionName });
  const [[linkedVault], [linkedRegistry], [linkedAsp], [depositVerifier], [paused], [enabled, minimumWei, vettingFeeBps, maximumRelayFeeWei]] =
    await Promise.all([
      call(entrypoint, selector("poolVault"), addressResult),
      call(vault, selector("keystore"), addressResult),
      call(vault, selector("aspRegistry"), addressResult),
      call(vault, selector("depositVerifier"), addressResult),
      call(vault, selector("paused"), boolResult),
      call(entrypoint, encodeFunctionData({ abi, functionName: "assets", args: [nativeEth] }), assetResult),
    ]);
  if (linkedVault.toLowerCase() !== vault || linkedRegistry.toLowerCase() !== registry
      || linkedAsp.toLowerCase() !== asp || depositVerifier.toLowerCase() !== verifierAddress) {
    throw new Error("Unexpected Sepolia privacy pool deployment.");
  }
  if (vettingFeeBps >= 10_000n || (enabled && minimumWei === 0n)) {
    throw new Error("Invalid Sepolia privacy pool asset config.");
  }
  const codeHash = async (address: Address) =>
    keccak256(bytes.parse(await reader.request("eth_getCode", [address, block.number])));
  const proxy = async (address: Address) => {
    const slot = word.parse(await reader.request("eth_getStorageAt", [address, implementationSlot, block.number]));
    if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(slot) || BigInt(slot) === 0n) {
      throw new Error("Invalid Sepolia privacy pool proxy implementation.");
    }
    const implementation = ("0x" + slot.slice(26).toLowerCase()) as Address;
    const [hash, proxyCodeHash] = await Promise.all([codeHash(implementation), codeHash(address)]);
    return { address, implementation, codeHash: hash, proxyCodeHash };
  };
  const [entrypointDeployment, vaultDeployment, registryDeployment, aspDeployment, verifierCodeHash] = await Promise.all([
    proxy(entrypoint),
    proxy(vault),
    proxy(registry),
    proxy(asp),
    codeHash(verifierAddress),
  ]);
  const registration = query ? await readRegistration(query) : undefined;
  const withdrawal = includeWithdrawal ? await readWithdrawal() : undefined;
  const ragequit = includeRagequit ? await readRagequit() : undefined;
  const confirmed = header.parse(await reader.request("eth_getBlockByNumber", [block.number, false]));
  if (confirmed.hash.toLowerCase() !== block.hash.toLowerCase()
      || confirmed.number !== block.number || confirmed.timestamp !== block.timestamp) {
    throw new Error("The verified Sepolia pool block changed during the read.");
  }
  return {
    blockNumber: Number(BigInt(block.number)),
    blockHash: block.hash,
    blockTimestamp: Number(BigInt(block.timestamp)),
    paused,
    eth: {
      enabled,
      minimumWei: minimumWei.toString(10),
      vettingFeeBps: Number(vettingFeeBps),
      maximumRelayFeeWei: maximumRelayFeeWei.toString(10),
    },
    entrypoint: entrypointDeployment,
    vault: vaultDeployment,
    registry: registryDeployment,
    asp: aspDeployment,
    depositVerifier: { address: verifierAddress, codeHash: verifierCodeHash },
    ...(registration ? { registration } : {}),
    ...(withdrawal ? { withdrawal } : {}),
    ...(ragequit ? { ragequitVerifier: ragequit.verifier, keystoreRoot: ragequit.keystoreRoot } : {}),
  };

  async function readRagequit() {
    const [[active], [keystoreRoot]] = await Promise.all([
      call(vault, encodeFunctionData({ abi, functionName: "ragequitVerifier" }), addressResult),
      call(registry, encodeFunctionData({ abi, functionName: "currentRoot" }), wordResult),
    ]);
    if (active.toLowerCase() !== ragequitVerifierAddress) {
      throw new Error("Unexpected ragequit verifier deployment.");
    }
    return {
      verifier: { address: ragequitVerifierAddress, codeHash: await codeHash(ragequitVerifierAddress) },
      keystoreRoot,
    };
  }

  async function readWithdrawal() {
    const circuit = keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 1n]));
    const [[index], [keystoreRoot], [associationRoot], [activeVerifier, selector], [relayVault], [relayEntrypoint]] = await Promise.all([
      call(vault, encodeFunctionData({ abi, functionName: "currentRootIndex" }), [{ type: "uint32" }]),
      call(registry, encodeFunctionData({ abi, functionName: "currentRoot" }), wordResult),
      call(asp, encodeFunctionData({ abi, functionName: "latestASPRoot" }), wordResult),
      call(vault, encodeFunctionData({ abi, functionName: "verifiers", args: [circuit] }), [{ type: "address" }, { type: "bytes4" }]),
      call(relay, encodeFunctionData({ abi, functionName: "POOL" }), addressResult),
      call(relay, encodeFunctionData({ abi, functionName: "ENTRYPOINT" }), addressResult),
    ]);
    if (activeVerifier.toLowerCase() !== withdrawVerifier || relayVault.toLowerCase() !== vault || relayEntrypoint.toLowerCase() !== entrypoint) {
      throw new Error("Unexpected withdrawal verifier or relay deployment.");
    }
    const [[stateRoot], circuitHash, relayHash] = await Promise.all([
      call(vault, encodeFunctionData({ abi, functionName: "roots", args: [BigInt(index)] }), wordResult),
      codeHash(withdrawVerifier),
      codeHash(relay),
    ]);
    return { stateRoot, keystoreRoot, associationRoot,
      verifier: { address: withdrawVerifier, codeHash: circuitHash }, selector,
      relay: { address: relay, codeHash: relayHash },
    };
  }

  async function readRegistration(query: PoolRegistrationQuery) {
    const { address } = query;
    const leaf = word.parse(query.leaf);
    const expectedViewingKey = word.parse(query.viewingKey);
    const expectedNullifyingHash = word.parse(query.nullifyingKeyHash);
    if (BigInt(leaf) === 0n || BigInt(expectedViewingKey) === 0n || BigInt(expectedNullifyingHash) === 0n) {
      throw new Error("Invalid local pool registration.");
    }
    const [[root], [viewingKey], [nullifyingKeyHash]] = await Promise.all([
      call(registry, encodeFunctionData({ abi, functionName: "currentRoot" }), wordResult),
      call(registry, encodeFunctionData({ abi, functionName: "viewingKeys", args: [address] }), wordResult),
      call(registry, encodeFunctionData({ abi, functionName: "nullifyingKeys", args: [address] }), wordResult),
    ]);
    const found = { address, root, viewingKey, nullifyingKeyHash, leaf, leafIndexPlusOne: 0, treeSize: 0 };
    if (viewingKey.toLowerCase() !== expectedViewingKey.toLowerCase()
        || nullifyingKeyHash.toLowerCase() !== expectedNullifyingHash.toLowerCase()) {
      return found;
    }
    const storage = async (storageSlot: Hex) =>
      BigInt(word.parse(await reader.request("eth_getStorageAt", [registry, storageSlot, block.number])));
    const [treeSize, index] = await Promise.all([
      storage(treeSizeSlot),
      storage(keccak256(concatHex([leaf, leafMappingSlot]))),
    ]);
    if (treeSize > maxKeystoreLeaves || index > treeSize || treeSize === 0n || BigInt(root) === 0n) {
      throw new Error("Invalid verified Keystore tree state.");
    }
    return { ...found, leafIndexPlusOne: Number(index), treeSize: Number(treeSize) };
  }
}

export async function readPoolAspCid(reader: PoolReader, blockNumber: number, expectedRoot: Hex): Promise<string> {
  const tag = toHex(blockNumber);
  const initial = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  const call = (functionName: "latestASPRoot" | "latestIPFSCID") =>
    reader.request("eth_call", [{ to: asp, data: encodeFunctionData({ abi, functionName }) }, tag]);
  const [root, raw] = await Promise.all([call("latestASPRoot"), call("latestIPFSCID")]);
  const end = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  if (initial.number !== tag || end.number !== tag || initial.hash !== end.hash || word.parse(root) !== expectedRoot) {
    throw new Error("The verified ASP snapshot root or block changed.");
  }
  const [encoded] = decodeAbiParameters([{ type: "bytes" }], bytes.parse(raw));
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded.slice(2), "hex"));
}

const BN254_ORDER = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const MAX_STATE_LEAVES = 1 << 22;
const keystoreEvents = parseAbi([
  "event LeafInserted(uint256 _newLeaf,uint256 _root,uint256 _leafIndex)",
  "event LeafUpdated(uint256 _newLeaf,uint256 _root,uint256 _leafIndex)",
]);
const leafInsertedTopic = toEventSelector(keystoreEvents[0]);
const leafUpdatedTopic = toEventSelector(keystoreEvents[1]);
const logEntry = z.object({
  address: logAddress,
  topics: z.array(word).max(4),
  data: bytes.or(z.literal("0x")),
  blockNumber: quantity,
  transactionIndex: quantity,
  logIndex: quantity,
  removed: z.literal(false).optional(),
});

function fieldWord(value: unknown, label: string): bigint {
  const parsed = word.parse(value);
  const n = BigInt(parsed);
  if (n === 0n || n >= BN254_ORDER) throw new Error(`Invalid pool ${label}.`);
  return n;
}

async function readVerifiedUint(reader: PoolReader, to: Address, blockTag: Hex, data: Hex): Promise<bigint> {
  const out = bytes.parse(await reader.request("eth_call", [{ to, data }, blockTag]));
  const [val] = decodeAbiParameters(uint256Result, out);
  if (encodeAbiParameters(uint256Result, [val]).toLowerCase() !== out.toLowerCase()) {
    throw new Error("Invalid pool uint256 contract response.");
  }
  return val;
}

async function readVerifiedBool(reader: PoolReader, to: Address, blockTag: Hex, data: Hex): Promise<boolean> {
  const out = bytes.parse(await reader.request("eth_call", [{ to, data }, blockTag]));
  const [val] = decodeAbiParameters(boolResult, out);
  if (encodeAbiParameters(boolResult, [val]).toLowerCase() !== out.toLowerCase()) {
    throw new Error("Invalid pool boolean contract response.");
  }
  return val;
}

/** Read the verified latest header base fee to price EIP-1559 pool deposits and ragequits cleanly. */
export async function readPoolFeeSuggestion(reader: PoolReader) {
  const latest = z.object({ number: quantity, baseFeePerGas: uintQuantity.optional() }).parse(
    await reader.request("eth_getBlockByNumber", ["latest", false]),
  );
  const baseFee = latest.baseFeePerGas ? BigInt(latest.baseFeePerGas) : 1_000_000_000n;
  const priority = 1_000_000_000n;
  const minMaxFee = 3_000_000_000n;
  const capMaxFee = 50_000_000_000n;
  const computed = baseFee * 2n + priority;
  const maxFeePerGas = computed < minMaxFee ? minMaxFee : computed > capMaxFee ? capMaxFee : computed;
  return {
    blockNumber: Number(BigInt(latest.number)),
    baseFeePerGas: baseFee.toString(10),
    maxFeePerGas: maxFeePerGas.toString(10),
    maxPriorityFeePerGas: priority.toString(10),
  };
}

/**
 * Fetch one PoolVault receipt in a verified block and its Vault logs for Rust note decryption. The
 * newest verified header is enough: recovering a note changes no local state, and a note from a
 * reorged-out deposit can't be withdrawn (withdrawals prove against finalized roots).
 */
export async function readPoolReceiptWithLogs(reader: PoolReader, hash: Hex) {
  const normalized = word.parse(hash).toLowerCase() as Hex;
  const latest = header.parse(await reader.request("eth_getBlockByNumber", ["latest", false]));
  const raw = await reader.request("eth_getTransactionReceipt", [normalized]);
  if (raw == null) return null;
  const receipt = scanReceipt.extend({ blockHash: word }).parse(raw);
  if (receipt.transactionHash.toLowerCase() !== normalized) throw new Error("Unexpected receipt hash.");
  if (BigInt(receipt.blockNumber) > BigInt(latest.number)) return null;
  const canonical = header.parse(await reader.request("eth_getBlockByNumber", [receipt.blockNumber, false]));
  if (canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
      || BigInt(canonical.number) !== BigInt(receipt.blockNumber)) {
    throw new Error("Pool receipt isn't in the verified block.");
  }
  return {
    transactionHash: receipt.transactionHash,
    blockNumber: Number(BigInt(receipt.blockNumber)),
    timestamp: Number(BigInt(canonical.timestamp)),
    logs: receipt.logs.filter((log) => log.address.toLowerCase() === vault),
  };
}

/** Query ONLY commitment creation timestamp (never called with a nullifier). */
export async function readPoolCommitmentState(reader: PoolReader, commitment: Hex, tag: "latest" | "finalized" = "finalized") {
  const c = fieldWord(commitment, "commitment");
  const block = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  const createdAt = await readVerifiedUint(
    reader,
    vault,
    block.number,
    encodeFunctionData({ abi, functionName: "commitments", args: [c] }),
  );
  return {
    blockNumber: Number(BigInt(block.number)),
    blockHash: block.hash,
    blockTimestamp: Number(BigInt(block.timestamp)),
    createdAt: Number(createdAt),
  };
}

/** Query ONLY nullifier spent timestamp (never called with a commitment). */
export async function readPoolNullifierState(reader: PoolReader, nullifier: Hex, tag: "latest" | "finalized" = "finalized") {
  const n = fieldWord(nullifier, "nullifier");
  const block = header.parse(await reader.request("eth_getBlockByNumber", [tag, false]));
  const spentAt = await readVerifiedUint(
    reader,
    vault,
    block.number,
    encodeFunctionData({ abi, functionName: "spentNullifiers", args: [n] }),
  );
  return {
    blockNumber: Number(BigInt(block.number)),
    blockHash: block.hash,
    blockTimestamp: Number(BigInt(block.timestamp)),
    spentAt: Number(spentAt),
  };
}

/** Check whether a previously-used root is still recognized by PoolVault / Keystore at finality. */
export async function readPoolRootsKnown(reader: PoolReader, stateRoot: Hex, keystoreRoot: Hex) {
  const sr = fieldWord(stateRoot, "stateRoot");
  const kr = fieldWord(keystoreRoot, "keystoreRoot");
  const finalized = header.parse(await reader.request("eth_getBlockByNumber", ["finalized", false]));
  const [stateRootKnown, keystoreRootKnown] = await Promise.all([
    readVerifiedBool(reader, vault, finalized.number, encodeFunctionData({ abi, functionName: "isKnownRoot", args: [sr] })),
    readVerifiedBool(reader, registry, finalized.number, encodeFunctionData({ abi, functionName: "isKnownRoot", args: [kr] })),
  ]);
  return {
    blockNumber: Number(BigInt(finalized.number)),
    blockTimestamp: Number(BigInt(finalized.timestamp)),
    stateRootKnown,
    keystoreRootKnown,
  };
}

async function fetchLogsAdaptive(
  rpc: { request(method: string, params: unknown[]): Promise<unknown> },
  address: Address,
  topics: Hex[],
  fromBlock: number,
  toBlock: number,
) {
  if (fromBlock > toBlock) return [];
  const collected: z.infer<typeof logEntry>[] = [];
  let cursor = fromBlock;
  let chunk = 50_000;
  while (cursor <= toBlock) {
    const end = Math.min(toBlock, cursor + chunk - 1);
    let raw: unknown;
    try {
      raw = await rpc.request("eth_getLogs", [{
        address,
        topics: [topics],
        fromBlock: toHex(cursor),
        toBlock: toHex(end),
      }]);
    } catch (e) {
      const size = end - cursor + 1;
      if (size <= 1 || !isRangeTooLargeError(e)
          || (e instanceof Error && /rate.limit|too many requests|\b429\b/i.test(e.message))) throw e;
      chunk = Math.floor(size / 2);
      continue;
    }
    const logs = z.array(logEntry).parse(raw);
    if (logs.some((log) => BigInt(log.blockNumber) < cursor || BigInt(log.blockNumber) > end)) {
      throw new Error("A pool log is outside the requested block range.");
    }
    collected.push(...logs);
    cursor = end + 1;
  }
  collected.sort((a, b) =>
    Number(BigInt(a.blockNumber) - BigInt(b.blockNumber))
    || Number(BigInt(a.transactionIndex) - BigInt(b.transactionIndex))
    || Number(BigInt(a.logIndex) - BigInt(b.logIndex)),
  );
  return collected;
}

function uintToWord(n: bigint): Hex {
  if (n < 0n || n >= BN254_ORDER) throw new Error("Leaf value outside BN254 field.");
  return `0x${n.toString(16).padStart(64, "0")}`;
}

export interface TreeCache {
  blockNumber: number;
  leaves: Hex[];
}

export async function readPoolStateLeaves(
  rpc: { request(method: string, params: unknown[]): Promise<unknown> },
  targetBlock: number,
  cache?: TreeCache,
): Promise<TreeCache> {
  if (!Number.isSafeInteger(targetBlock) || targetBlock < POOL_DEPLOY_BLOCK) {
    throw new Error("Invalid state tree target block.");
  }
  const reusable = cache && cache.blockNumber <= targetBlock && cache.blockNumber >= POOL_DEPLOY_BLOCK;
  const leaves: Hex[] = reusable ? cache.leaves.slice() : [];
  const startBlock = reusable ? cache.blockNumber + 1 : POOL_DEPLOY_BLOCK;
  const logs = await fetchLogsAdaptive(rpc, vault, [insertions], startBlock, targetBlock);
  for (const log of logs) {
    if (log.address.toLowerCase() !== vault || log.topics[0] !== insertions) continue;
    const { args } = decodeEventLog({ abi: events, eventName: "LeavesInserted", topics: [insertions], data: log.data });
    if (!args) throw new Error("Invalid PoolVault LeavesInserted log.");
    const startIdx = Number(args.startIndex);
    if (!Number.isSafeInteger(startIdx) || startIdx !== leaves.length || args.leaves.length === 0) {
      throw new Error("Pool state leaves contain an unexpected index gap.");
    }
    if (leaves.length + args.leaves.length > MAX_STATE_LEAVES) {
      throw new Error("Pool state tree exceeds circuit depth.");
    }
    for (const leaf of args.leaves) leaves.push(uintToWord(leaf));
  }
  return { blockNumber: targetBlock, leaves };
}

export async function readPoolKeystoreLeaves(
  rpc: { request(method: string, params: unknown[]): Promise<unknown> },
  targetBlock: number,
  cache?: TreeCache,
): Promise<TreeCache> {
  if (!Number.isSafeInteger(targetBlock) || targetBlock < POOL_DEPLOY_BLOCK) {
    throw new Error("Invalid Keystore tree target block.");
  }
  const reusable = cache && cache.blockNumber <= targetBlock && cache.blockNumber >= POOL_DEPLOY_BLOCK;
  const leaves: Hex[] = reusable ? cache.leaves.slice() : [];
  const startBlock = reusable ? cache.blockNumber + 1 : POOL_DEPLOY_BLOCK;
  const logs = await fetchLogsAdaptive(rpc, registry, [leafInsertedTopic, leafUpdatedTopic], startBlock, targetBlock);
  for (const log of logs) {
    if (log.address.toLowerCase() !== registry) continue;
    const t0 = log.topics[0];
    if (t0 === leafInsertedTopic) {
      const { args } = decodeEventLog({ abi: keystoreEvents, eventName: "LeafInserted", topics: [leafInsertedTopic], data: log.data });
      if (!args) throw new Error("Invalid Keystore LeafInserted log.");
      const idx = Number(args._leafIndex);
      if (!Number.isSafeInteger(idx) || idx !== leaves.length || BigInt(leaves.length) >= maxKeystoreLeaves) {
        throw new Error("Keystore leaves contain an unexpected index.");
      }
      leaves.push(uintToWord(args._newLeaf));
    } else if (t0 === leafUpdatedTopic) {
      const { args } = decodeEventLog({ abi: keystoreEvents, eventName: "LeafUpdated", topics: [leafUpdatedTopic], data: log.data });
      if (!args) throw new Error("Invalid Keystore LeafUpdated log.");
      const idx = Number(args._leafIndex);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= leaves.length) {
        throw new Error("Keystore LeafUpdated index out of bounds.");
      }
      leaves[idx] = uintToWord(args._newLeaf);
    }
  }
  return { blockNumber: targetBlock, leaves };
}
