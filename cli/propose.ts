#!/usr/bin/env bun
/**
 * Propose a transaction to a Safe's queue via the Safe Transaction Service.
 *
 * Builds a Safe transaction, signs its EIP-712 hash with a proposer key, and
 * submits it to the Safe Transaction Service so the Safe's owners can review,
 * sign, and execute it in Safe{Wallet}. This tool only PROPOSES — it never
 * executes on-chain. It works on any chain the Safe Transaction Service
 * supports; the chainId is read from the RPC (eth_chainId), never hardcoded.
 *
 * Usage:
 *   bun run propose -- --rpc <url> --safe <addr> --to <addr> --data <hex> [options]
 *
 * Options:
 *   --rpc <url>            RPC endpoint; chainId is derived from it (required)
 *   --safe <addr>         Safe account address (required)
 *   --to <addr>           Transaction target address (required)
 *   --data <hex>          Calldata hex, e.g. 0x… (default: 0x)
 *   --value <wei>         Value in wei (default: 0)
 *   --operation <0|1>     0 = Call, 1 = DelegateCall (default: 0)
 *   --nonce <n>           Safe nonce override
 *                         (default: next queue nonce; on-chain nonce for --dry-run)
 *   --origin <label>      Label recorded with the proposal (default: prettysafe)
 *   --tx-service-url <url> Override the Safe Transaction Service base URL
 *                         (self-hosted / non-default services)
 *   --dry-run             Build + print the safeTxHash without proposing (no keys needed)
 *   --help                Show this help
 *
 * Environment (keys are read from the environment ONLY — never CLI args, never logged):
 *   SAFE_PROPOSER_PRIVATE_KEY   Proposer private key (0x-hex). Preferred.
 *   SAFE_PROPOSER_MNEMONIC      Proposer BIP-39 mnemonic (used if PRIVATE_KEY is unset).
 *   SAFE_API_KEY                API key for the hosted Safe Transaction Service (safe.global).
 *                               Required for real proposals unless --tx-service-url is self-hosted.
 *
 * SECURITY:
 *   - Keys are read from the environment ONLY. They are never accepted as CLI
 *     arguments and are never printed; only the derived proposer address is shown.
 *   - The proposer must be an owner or a registered delegate/proposer of the Safe;
 *     the Transaction Service is the authority on that. Proposing merely adds a
 *     transaction to the queue — owners still sign and execute it in Safe{Wallet}.
 *   - Prefer a low-privilege delegate/proposer key here; keep full owner keys away
 *     from automation.
 *
 * The pure helpers below (parseAddress, parseData, parseValueWei, parseOperation,
 * parseNonce, safeQueueUrl, resolveProposer) throw on invalid input and are exported
 * for unit testing (see propose-test.ts). The CLI entry is guarded by
 * `import.meta.main`, so importing this module runs nothing.
 */

import { parseArgs } from "util";
import { getAddress, isHex, type Address } from "viem";
import { Wallet } from "ethers";
import Safe from "@safe-global/protocol-kit";
import SafeApiKit from "@safe-global/api-kit";
import { OperationType, type MetaTransactionData } from "@safe-global/types-kit";
import { SUPPORTED_NETWORKS } from "@prettysafe/core";

export const USAGE = `Usage:
  bun run propose -- --rpc <url> --safe <addr> --to <addr> --data <hex> [options]

Options:
  --rpc <url>             RPC endpoint; chainId is derived from it (required)
  --safe <addr>          Safe account address (required)
  --to <addr>            Transaction target address (required)
  --data <hex>           Calldata hex (default: 0x)
  --value <wei>          Value in wei (default: 0)
  --operation <0|1>      0 = Call, 1 = DelegateCall (default: 0)
  --nonce <n>            Safe nonce override (default: next queue nonce; on-chain for --dry-run)
  --origin <label>       Label recorded with the proposal (default: prettysafe)
  --tx-service-url <url> Override the Safe Transaction Service base URL
  --dry-run              Build + print safeTxHash without proposing (no keys needed)
  --help                 Show this help

Environment (keys are read from the environment ONLY — never CLI args, never logged):
  SAFE_PROPOSER_PRIVATE_KEY   Proposer private key (0x-hex). Preferred.
  SAFE_PROPOSER_MNEMONIC      Proposer BIP-39 mnemonic (fallback).
  SAFE_API_KEY                API key for the hosted Safe Transaction Service.`;

// ── Pure, testable helpers (throw Error on invalid input; no process exit) ──

/** Validate and checksum an address. Throws on a missing or malformed value. */
export function parseAddress(value: string | undefined, flag: string): Address {
  if (!value) throw new Error(`${flag} is required`);
  try {
    return getAddress(value);
  } catch {
    throw new Error(`${flag} is not a valid address: ${value}`);
  }
}

/** Normalize calldata (default 0x). Throws unless it is 0x-prefixed even-length hex. */
export function parseData(raw: string | undefined): string {
  const data = (raw ?? "0x").trim();
  if (!isHex(data) || data.length % 2 !== 0) {
    throw new Error(`--data must be 0x-prefixed hex with an even length: ${data}`);
  }
  return data;
}

/** Parse a non-negative wei amount into a decimal string. Throws on invalid input. */
export function parseValueWei(raw: string | undefined): string {
  if (raw === undefined) return "0";
  // BigInt("") and BigInt("   ") are both 0n — reject blank input instead of
  // silently treating a malformed money field as a 0-wei transfer.
  if (raw.trim() === "") throw new Error(`--value must be an integer amount in wei: ${raw}`);
  let parsed: bigint;
  try {
    parsed = BigInt(raw);
  } catch {
    throw new Error(`--value must be an integer amount in wei: ${raw}`);
  }
  if (parsed < 0n) throw new Error(`--value must be non-negative: ${raw}`);
  return parsed.toString();
}

/** Parse the operation flag: "0" → Call, "1" → DelegateCall. Throws otherwise. */
export function parseOperation(raw: string | undefined): OperationType {
  const op = raw ?? "0";
  if (op !== "0" && op !== "1") {
    throw new Error(`--operation must be 0 (Call) or 1 (DelegateCall): ${op}`);
  }
  return op === "1" ? OperationType.DelegateCall : OperationType.Call;
}

/**
 * Parse an optional non-negative integer nonce override. Throws on invalid input.
 * Uses BigInt (not Number) so scientific notation ("1e2"), decimals, and oversized
 * values that would silently round are rejected rather than proposing at a wrong nonce.
 */
export function parseNonce(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim() === "") throw new Error(`--nonce must be a non-negative integer: ${raw}`);
  let parsed: bigint;
  try {
    parsed = BigInt(raw.trim());
  } catch {
    throw new Error(`--nonce must be a non-negative integer: ${raw}`);
  }
  if (parsed < 0n) throw new Error(`--nonce must be a non-negative integer: ${raw}`);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`--nonce is too large: ${raw}`);
  return Number(parsed);
}

/** Build the Safe{Wallet} queue deep link (EIP-3770 prefix, numeric chainId fallback). */
export function safeQueueUrl(chainId: number, safe: string): string {
  const prefix = SUPPORTED_NETWORKS[chainId]?.safeAppPrefix ?? String(chainId);
  return `https://app.safe.global/transactions/queue?safe=${prefix}:${safe}`;
}

/**
 * Strip the path/query of any URL in a message before it is printed. Provider RPC
 * URLs routinely embed an API key in the path or query (e.g. Alchemy/Infura), and
 * provider HTTP errors echo the full URL verbatim — so a network failure would
 * otherwise leak that key to stderr / CI logs / shell history. The scheme+host is
 * kept for context; everything after it is redacted.
 */
export function redactSecrets(message: string): string {
  return message.replace(/(https?:\/\/[^/?\s]+)[/?]\S*/gi, "$1/<redacted>");
}

export interface Proposer {
  privateKey: string;
  address: string;
  source: string;
}

/**
 * Resolve the proposer from environment variables (never CLI args). Prefers
 * SAFE_PROPOSER_PRIVATE_KEY, then SAFE_PROPOSER_MNEMONIC. Returns null if neither
 * is set; throws on an invalid key/mnemonic. `env` is injectable for testing.
 * Keys are never logged — only the derived address is returned.
 */
export function resolveProposer(
  env: Record<string, string | undefined> = process.env
): Proposer | null {
  const rawKey = env.SAFE_PROPOSER_PRIVATE_KEY?.trim();
  if (rawKey) {
    const privateKey = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
    let address: string;
    try {
      address = new Wallet(privateKey).address;
    } catch {
      throw new Error("SAFE_PROPOSER_PRIVATE_KEY is not a valid private key.");
    }
    return { privateKey, address, source: "SAFE_PROPOSER_PRIVATE_KEY" };
  }
  const mnemonic = env.SAFE_PROPOSER_MNEMONIC?.trim();
  if (mnemonic) {
    try {
      const wallet = Wallet.fromPhrase(mnemonic);
      return {
        privateKey: wallet.privateKey,
        address: wallet.address,
        source: "SAFE_PROPOSER_MNEMONIC",
      };
    } catch {
      throw new Error("SAFE_PROPOSER_MNEMONIC is not a valid BIP-39 mnemonic.");
    }
  }
  return null;
}

// ── CLI plumbing ──────────────────────────────────────────────────────

/** Validation / usage error: print message + usage, then exit non-zero. */
function fail(message: string): never {
  console.error(`Error: ${redactSecrets(message)}\n`);
  console.error(USAGE);
  process.exit(1);
}

/** Runtime error (RPC / Transaction Service): print message, then exit non-zero. */
function die(message: string): never {
  console.error(`Error: ${redactSecrets(message)}`);
  process.exit(1);
}

/** Run a validator, turning any thrown Error into a usage-style failure. */
function checked<T>(validate: () => T): T {
  try {
    return validate();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

function parseCliArgs() {
  try {
    return parseArgs({
      args: Bun.argv,
      options: {
        rpc: { type: "string" },
        safe: { type: "string" },
        to: { type: "string" },
        data: { type: "string" },
        value: { type: "string" },
        operation: { type: "string" },
        nonce: { type: "string" },
        origin: { type: "string" },
        "tx-service-url": { type: "string" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

async function runCli(): Promise<void> {
  const { values } = parseCliArgs();

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  // ── Validate + normalize inputs (usage errors) ──
  if (!values.rpc) fail("--rpc is required");
  const rpc = values.rpc;
  const safeAddress = checked(() => parseAddress(values.safe, "--safe"));
  const toAddress = checked(() => parseAddress(values.to, "--to"));
  const data = checked(() => parseData(values.data));
  const value = checked(() => parseValueWei(values.value));
  const operation = checked(() => parseOperation(values.operation));
  const nonceOverride = checked(() => parseNonce(values.nonce));

  const origin = values.origin ?? "prettysafe";
  const txServiceUrl = values["tx-service-url"]?.trim() || undefined;
  const dryRun = values["dry-run"] ?? false;

  // ── Proposer key (env-only; never needed for --dry-run) ──
  let proposer: Proposer | null = null;
  if (!dryRun) {
    proposer = checked(() => resolveProposer());
    if (!proposer) {
      fail(
        "No proposer key found. Set SAFE_PROPOSER_PRIVATE_KEY or SAFE_PROPOSER_MNEMONIC " +
          "(environment only), or pass --dry-run to build without proposing."
      );
    }
    if (!txServiceUrl && !process.env.SAFE_API_KEY?.trim()) {
      fail(
        "SAFE_API_KEY is required to propose to the hosted Safe Transaction Service. " +
          "Create one at https://developer.safe.global, or pass --tx-service-url for a self-hosted service."
      );
    }
  }

  // ── Build, (optionally) sign, and propose (runtime errors) ──
  try {
    const signer = dryRun ? undefined : proposer!.privateKey;
    const kit = await Safe.init({ provider: rpc, signer, safeAddress });

    const chainId = Number(await kit.getChainId());
    const network = SUPPORTED_NETWORKS[chainId];
    const apiKey = process.env.SAFE_API_KEY?.trim() || undefined;
    const apiKit = dryRun
      ? null
      : new SafeApiKit({ chainId: BigInt(chainId), txServiceUrl, apiKey });

    let nonce: number;
    let nonceSource: string;
    if (nonceOverride !== undefined) {
      nonce = nonceOverride;
      nonceSource = "override";
    } else if (dryRun) {
      nonce = await kit.getNonce();
      nonceSource = "on-chain";
    } else {
      nonce = Number(await apiKit!.getNextNonce(safeAddress));
      nonceSource = "next queue";
    }

    const metaTx: MetaTransactionData = { to: toAddress, value, data, operation };
    const safeTx = await kit.createTransaction({
      transactions: [metaTx],
      options: { nonce },
    });
    const safeTxHash = await kit.getTransactionHash(safeTx);

    console.log(`Safe:       ${safeAddress}`);
    console.log(`Chain:      ${chainId}${network ? ` (${network.name})` : ""}`);
    console.log(`To:         ${toAddress}`);
    console.log(`Value:      ${value} wei`);
    console.log(
      `Operation:  ${operation} (${operation === OperationType.DelegateCall ? "DelegateCall" : "Call"})`
    );
    console.log(`Data:       ${data}`);
    console.log(`Nonce:      ${nonce} (${nonceSource})`);
    console.log(`Origin:     ${origin}`);
    console.log(`safeTxHash: ${safeTxHash}`);

    if (dryRun) {
      console.log(`\nDry run — transaction was NOT proposed.`);
      console.log(`Set a proposer key (and SAFE_API_KEY) and drop --dry-run to submit.`);
      return;
    }

    console.log(`\nSigning as ${proposer!.address} (from ${proposer!.source})`);
    const signature = await kit.signHash(safeTxHash);
    await apiKit!.proposeTransaction({
      safeAddress,
      safeTransactionData: safeTx.data,
      safeTxHash,
      senderAddress: proposer!.address,
      senderSignature: signature.data,
      origin,
    });

    console.log(`Proposed. Owners can review, sign, and execute here:`);
    console.log(`  ${safeQueueUrl(chainId, safeAddress)}`);
  } catch (err) {
    die(err instanceof Error ? err.message : String(err));
  }
}

if (import.meta.main) {
  await runCli();
}
