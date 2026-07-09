#!/usr/bin/env bun
/**
 * Unit tests for the pure helpers in propose.ts — argument parsing, the
 * Safe{Wallet} deep link, and env-only proposer-key resolution. No network,
 * no GPU, deterministic.
 *
 * Run: bun run propose:test
 *
 * WARNING: The private key and mnemonic below are the well-known public
 *    hardhat/anvil test vectors — PUBLIC TEST DATA. Never send real funds to
 *    the derived address. They exercise key handling without any real secret.
 */

import { OperationType } from "@safe-global/types-kit";
import {
  parseAddress,
  parseData,
  parseValueWei,
  parseOperation,
  parseNonce,
  safeQueueUrl,
  redactSecrets,
  resolveProposer,
} from "./propose.ts";

// ── Test vectors (all public) ─────────────────────────────────────────
const SAFE = "0xFafa4243Ec016187E03388d70B7c5819616C44D5"; // real Base Safe, checksummed
const SAFE_LOWER = "0xfafa4243ec016187e03388d70b7c5819616c44d5";
const TEST_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_PK_NO_0X = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_MNEMONIC = "test test test test test test test test test test test junk";
const TEST_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // account 0 of both vectors

// ── Tiny assertion harness (matches repo test convention) ─────────────
let passed = 0;
let failed = 0;

function eq(label: string, actual: unknown, expected: unknown): void {
  if (actual === expected) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    console.log(`  FAIL: ${label}`);
    console.log(`        expected: ${String(expected)}`);
    console.log(`        actual:   ${String(actual)}`);
  }
}

function throwsWith(label: string, fn: () => unknown, needle: string): void {
  try {
    fn();
    failed++;
    console.log(`  FAIL: ${label} (expected a throw, got none)`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes(needle)) {
      passed++;
      console.log(`  PASS: ${label}`);
    } else {
      failed++;
      console.log(`  FAIL: ${label} (threw, but message lacked "${needle}")`);
      console.log(`        message: ${msg}`);
    }
  }
}

// ── parseAddress ──────────────────────────────────────────────────────
console.log("parseAddress:");
eq("checksummed passes through", parseAddress(SAFE, "--safe"), SAFE);
eq("lowercase is checksummed", parseAddress(SAFE_LOWER, "--safe"), SAFE);
throwsWith("undefined -> required", () => parseAddress(undefined, "--safe"), "--safe is required");
throwsWith("empty -> required", () => parseAddress("", "--to"), "--to is required");
throwsWith("too short -> invalid", () => parseAddress("0x1234", "--safe"), "not a valid address");
throwsWith("garbage -> invalid", () => parseAddress("nope", "--to"), "not a valid address");

// ── parseData ─────────────────────────────────────────────────────────
console.log("\nparseData:");
eq("undefined -> 0x", parseData(undefined), "0x");
eq("0x -> 0x", parseData("0x"), "0x");
eq("valid calldata preserved", parseData("0x99a88ec4"), "0x99a88ec4");
eq("trims surrounding whitespace", parseData("  0xabcd  "), "0xabcd");
throwsWith("odd length -> throws", () => parseData("0x123"), "even length");
throwsWith("non-hex -> throws", () => parseData("0xZZ"), "0x-prefixed hex");
throwsWith("missing 0x prefix -> throws", () => parseData("1234"), "0x-prefixed hex");

// ── parseValueWei ─────────────────────────────────────────────────────
console.log("\nparseValueWei:");
eq("undefined -> 0", parseValueWei(undefined), "0");
eq("0 -> 0", parseValueWei("0"), "0");
eq("1e18 preserved", parseValueWei("1000000000000000000"), "1000000000000000000");
eq("hex normalized to decimal", parseValueWei("0x0a"), "10");
throwsWith("negative -> throws", () => parseValueWei("-5"), "non-negative");
throwsWith("decimal -> throws", () => parseValueWei("1.5"), "integer amount in wei");
throwsWith("garbage -> throws", () => parseValueWei("abc"), "integer amount in wei");
throwsWith("empty -> throws", () => parseValueWei(""), "integer amount in wei");
throwsWith("whitespace -> throws", () => parseValueWei("   "), "integer amount in wei");

// ── parseOperation ────────────────────────────────────────────────────
console.log("\nparseOperation:");
eq("undefined -> Call", parseOperation(undefined), OperationType.Call);
eq("0 -> Call", parseOperation("0"), OperationType.Call);
eq("1 -> DelegateCall", parseOperation("1"), OperationType.DelegateCall);
throwsWith("2 -> throws", () => parseOperation("2"), "must be 0 (Call) or 1 (DelegateCall)");
throwsWith("word -> throws", () => parseOperation("call"), "must be 0 (Call) or 1 (DelegateCall)");

// ── parseNonce ────────────────────────────────────────────────────────
console.log("\nparseNonce:");
eq("undefined -> undefined", parseNonce(undefined), undefined);
eq("0 -> 0", parseNonce("0"), 0);
eq("5 -> 5", parseNonce("5"), 5);
throwsWith("negative -> throws", () => parseNonce("-1"), "non-negative integer");
throwsWith("decimal -> throws", () => parseNonce("1.5"), "non-negative integer");
throwsWith("garbage -> throws", () => parseNonce("abc"), "non-negative integer");
throwsWith("scientific notation -> throws", () => parseNonce("1e2"), "non-negative integer");
throwsWith("empty -> throws", () => parseNonce(""), "non-negative integer");
throwsWith("oversized (rounds in Number) -> throws", () => parseNonce("9007199254740993"), "too large");

// ── safeQueueUrl ──────────────────────────────────────────────────────
console.log("\nsafeQueueUrl:");
const q = "https://app.safe.global/transactions/queue?safe=";
eq("base prefix (8453)", safeQueueUrl(8453, SAFE), `${q}base:${SAFE}`);
eq("eth prefix (1)", safeQueueUrl(1, SAFE), `${q}eth:${SAFE}`);
eq("sepolia prefix (11155111)", safeQueueUrl(11155111, SAFE), `${q}sep:${SAFE}`);
eq("unknown chain -> numeric fallback", safeQueueUrl(999999, SAFE), `${q}999999:${SAFE}`);

// ── redactSecrets (never leak a provider key embedded in an RPC URL) ──
console.log("\nredactSecrets:");
{
  // A fake provider key in the URL path — the common Alchemy/Infura shape.
  const leaked = "HTTP request failed.\nURL: https://eth-mainnet.g.alchemy.com/v2/SUPERSECRET123\nDetails: ...";
  const scrubbed = redactSecrets(leaked);
  eq("strips the secret path", scrubbed.includes("SUPERSECRET123"), false);
  eq("keeps scheme+host for context", scrubbed.includes("https://eth-mainnet.g.alchemy.com/<redacted>"), true);
}
eq(
  "redacts a key in the query string",
  redactSecrets("boom https://rpc.example.com/rpc?apikey=SECRETKEY").includes("SECRETKEY"),
  false
);
eq("leaves non-URL text untouched", redactSecrets("could not detect network"), "could not detect network");
eq(
  "leaves a bare host (no path/query) untouched",
  redactSecrets("see https://developer.safe.global"),
  "see https://developer.safe.global"
);

// ── resolveProposer (env injected; PUBLIC test vectors only) ──────────
console.log("\nresolveProposer:");
eq("no vars set -> null", resolveProposer({}), null);
eq("blank key -> null", resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: "   " }), null);

const fromPk = resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: TEST_PK });
eq("private key -> derived address", fromPk?.address, TEST_ADDR);
eq("private key -> source label", fromPk?.source, "SAFE_PROPOSER_PRIVATE_KEY");

eq(
  "private key without 0x -> same address",
  resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: TEST_PK_NO_0X })?.address,
  TEST_ADDR
);
eq(
  "private key is trimmed",
  resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: `  ${TEST_PK}  ` })?.address,
  TEST_ADDR
);

const fromMnemonic = resolveProposer({ SAFE_PROPOSER_MNEMONIC: TEST_MNEMONIC });
eq("mnemonic -> derived address", fromMnemonic?.address, TEST_ADDR);
eq("mnemonic -> source label", fromMnemonic?.source, "SAFE_PROPOSER_MNEMONIC");

eq(
  "private key takes precedence over mnemonic",
  resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: TEST_PK, SAFE_PROPOSER_MNEMONIC: "unused garbage phrase" })?.source,
  "SAFE_PROPOSER_PRIVATE_KEY"
);

throwsWith(
  "invalid private key -> throws",
  () => resolveProposer({ SAFE_PROPOSER_PRIVATE_KEY: "0xabc" }),
  "not a valid private key"
);
throwsWith(
  "invalid mnemonic -> throws",
  () => resolveProposer({ SAFE_PROPOSER_MNEMONIC: "definitely not a real bip39 mnemonic phrase" }),
  "not a valid BIP-39 mnemonic"
);

// ── Summary ───────────────────────────────────────────────────────────
console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed} tests`);
if (failed > 0) process.exit(1);
console.log("All propose unit tests passed.");
