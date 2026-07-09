#!/usr/bin/env bun
/**
 * End-to-end regression test for `propose`.
 *
 * Runs the real CLI in --dry-run against the live Base Safe and asserts the
 * exact safeTxHash and auto-derived chainId. This exercises the whole path:
 * arg parsing → Safe.init → getChainId → createTransaction → getTransactionHash.
 *
 * Requires network access to a Base RPC (override with PROPOSE_E2E_RPC).
 * Run: bun run propose:e2e
 *
 * All values below are public on-chain data.
 */

import { join } from "path";

const RPC = process.env.PROPOSE_E2E_RPC ?? "https://mainnet.base.org";
const SAFE = "0xFafa4243Ec016187E03388d70B7c5819616C44D5";
const TO = "0x00000000009209F45C2822E3f11b7a73014130F1";
const DATA =
  "0x99a88ec40000000000000000000000000000000000c39a0f674c12a5e63eb8031b550b6f0000000000000000000000000000000004680aee0e3a61a5ce62481319b0ab10";
const NONCE = "5";
const EXPECTED_HASH = "0xa01221ad2c4feecd51c12e0a3da1f00a76cfdd494f3d3f869087533ca7d2fb48";
const EXPECTED_CHAIN = "8453";

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    console.log(`  FAIL: ${label}`);
    if (detail) console.log(`        ${detail}`);
  }
}

const script = join(import.meta.dir, "propose.ts");
console.log(`Running: propose --dry-run against Base Safe ${SAFE} (nonce ${NONCE})`);
console.log(`RPC: ${RPC}\n`);

const proc = Bun.spawn(
  ["bun", script, "--rpc", RPC, "--safe", SAFE, "--to", TO, "--data", DATA, "--dry-run", "--nonce", NONCE],
  { stdout: "pipe", stderr: "pipe" }
);
const stdout = await new Response(proc.stdout).text();
const stderr = await new Response(proc.stderr).text();
const code = await proc.exited;

if (code !== 0) {
  console.log(`  FAIL: CLI exited with code ${code}`);
  console.log((stderr || stdout).trim());
  console.log(`\nResults: 0 passed, 1 failed`);
  console.log("Note: this test needs network access to a Base RPC (set PROPOSE_E2E_RPC).");
  process.exit(1);
}

// The exact safeTxHash is the real chain check: chainId is baked into the EIP-712
// domain, so a wrong/hardcoded chain would change this hash. (This RPC and expected
// chain are both Base, so the separate Chain: line below is a display check, not
// proof of derivation — that would need a second chain with a known Safe.)
const hash = stdout.match(/safeTxHash:\s*(0x[0-9a-fA-F]{64})/)?.[1];
check(`safeTxHash === ${EXPECTED_HASH} (pins chainId ${EXPECTED_CHAIN} via EIP-712 domain)`, hash === EXPECTED_HASH, `got: ${hash ?? "(not found)"}`);
check(
  `reported chainId line is ${EXPECTED_CHAIN} (Base)`,
  new RegExp(`Chain:\\s*${EXPECTED_CHAIN}\\b`).test(stdout),
  "Chain line missing or wrong"
);
check("did not propose (dry run)", /transaction was NOT proposed/.test(stdout));

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed} tests`);
if (failed > 0) process.exit(1);
console.log("propose e2e regression passed.");
