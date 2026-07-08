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
 */

import { parseArgs } from "util";
import { getAddress, isHex, type Address } from "viem";
import { Wallet } from "ethers";
import Safe from "@safe-global/protocol-kit";
import SafeApiKit from "@safe-global/api-kit";
import { OperationType, type MetaTransactionData } from "@safe-global/types-kit";
import { SUPPORTED_NETWORKS } from "@prettysafe/core";

const USAGE = `Usage:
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

// ── Error helpers ─────────────────────────────────────────────────────
/** Validation / usage error: print message + usage, then exit non-zero. */
function fail(message: string): never {
  console.error(`Error: ${message}\n`);
  console.error(USAGE);
  process.exit(1);
}

/** Runtime error (RPC / Transaction Service): print message, then exit non-zero. */
function die(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

// ── CLI args ──────────────────────────────────────────────────────────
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

const { values } = parseCliArgs();

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

// ── Validate + normalize inputs ───────────────────────────────────────
function requireAddress(value: string | undefined, flag: string): Address {
  if (!value) fail(`${flag} is required`);
  try {
    return getAddress(value);
  } catch {
    fail(`${flag} is not a valid address: ${value}`);
  }
}

function parseValueWei(raw: string | undefined): string {
  let parsed: bigint;
  try {
    parsed = BigInt(raw ?? "0");
  } catch {
    fail(`--value must be an integer amount in wei: ${raw}`);
  }
  if (parsed < 0n) fail(`--value must be non-negative: ${raw}`);
  return parsed.toString();
}

if (!values.rpc) fail("--rpc is required");
const rpc = values.rpc;
const safeAddress = requireAddress(values.safe, "--safe");
const toAddress = requireAddress(values.to, "--to");

const data = (values.data ?? "0x").trim();
if (!isHex(data) || data.length % 2 !== 0) {
  fail(`--data must be 0x-prefixed hex with an even length: ${data}`);
}

const value = parseValueWei(values.value);

const operationRaw = values.operation ?? "0";
if (operationRaw !== "0" && operationRaw !== "1") {
  fail(`--operation must be 0 (Call) or 1 (DelegateCall): ${operationRaw}`);
}
const operation = operationRaw === "1" ? OperationType.DelegateCall : OperationType.Call;

let nonceOverride: number | undefined;
if (values.nonce !== undefined) {
  const parsed = Number(values.nonce);
  if (!Number.isInteger(parsed) || parsed < 0) {
    fail(`--nonce must be a non-negative integer: ${values.nonce}`);
  }
  nonceOverride = parsed;
}

const origin = values.origin ?? "prettysafe";
const txServiceUrl = values["tx-service-url"]?.trim() || undefined;
const dryRun = values["dry-run"] ?? false;

// ── Proposer key (env-only; never needed for --dry-run) ───────────────
interface Proposer {
  privateKey: string;
  address: string;
  source: string;
}

/** Resolve the proposer from the environment. Returns null if none is set. */
function resolveProposer(): Proposer | null {
  const rawKey = process.env.SAFE_PROPOSER_PRIVATE_KEY?.trim();
  if (rawKey) {
    const privateKey = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
    let address: string;
    try {
      address = new Wallet(privateKey).address;
    } catch {
      fail("SAFE_PROPOSER_PRIVATE_KEY is not a valid private key.");
    }
    return { privateKey, address, source: "SAFE_PROPOSER_PRIVATE_KEY" };
  }
  const mnemonic = process.env.SAFE_PROPOSER_MNEMONIC?.trim();
  if (mnemonic) {
    try {
      const wallet = Wallet.fromPhrase(mnemonic);
      return {
        privateKey: wallet.privateKey,
        address: wallet.address,
        source: "SAFE_PROPOSER_MNEMONIC",
      };
    } catch {
      fail("SAFE_PROPOSER_MNEMONIC is not a valid BIP-39 mnemonic.");
    }
  }
  return null;
}

let proposer: Proposer | null = null;
if (!dryRun) {
  proposer = resolveProposer();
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

/** Build the Safe{Wallet} queue deep link (EIP-3770 prefix, numeric chainId fallback). */
function safeQueueUrl(chainId: number, safe: string): string {
  const prefix = SUPPORTED_NETWORKS[chainId]?.safeAppPrefix ?? String(chainId);
  return `https://app.safe.global/transactions/queue?safe=${prefix}:${safe}`;
}

// ── Build, (optionally) sign, and propose ─────────────────────────────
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
    process.exit(0);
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
